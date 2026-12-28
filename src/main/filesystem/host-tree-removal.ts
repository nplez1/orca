/* eslint-disable max-lines -- Why: upstream-owned and at 293 of its 300-line budget; the fork's process-holder and VM-lease removal guards ride inside it, and splitting costs a permanent sync hunk. */
// Host deletion needs bounded Windows lock retries and unpatched fs for Electron’s .asar handling.

import { getErrorCode } from '../git/worktrees/worktree-operation-options'
import { readCheckoutMarkerFile } from './checkout-marker-file'
import {
  CheckoutIdentityRefusal,
  differentCheckoutAtPathError,
  LeftoverCheckoutFolderError,
  leftoverCheckoutFolderOf
} from '../../shared/worktree/removal/removal'
import { join, resolve, win32 } from 'node:path'
import { lstat, lstatBigInt, readdir, rm, rmdir, unlink } from './asar-transparent-fs'
import { assertNothingHeldOnWindows } from './windows-held-entry'
import { isWindowsAbsolutePathLike } from '../../shared/file-access/cross-platform-path'
import { isWslUncPath } from '../../shared/file-access/wsl-paths'
import { stripWin32LongPathPrefix } from '../../shared/file-access/windows-path-access'
import { removeTree } from '../../shared/file-write/windows-transient-lock-removal'
import {
  describeRemovalFailure,
  describeRemovalFailureWithProcesses,
  handleCheckoutRemovalFailure
} from './host-tree-removal-failure'

// A child that only Windows transient-lock retries can clear; anything else aborts the delete at once.
const TOLERATED_CHILD_FAILURES = ['EBUSY', 'EPERM', 'ENOTEMPTY']

/** Convert a native host filesystem path to the Win32 long-path namespace. */
export function toHostFilesystemPath(targetPath: string): string {
  // WSL callers supply POSIX paths even on Windows; do not interpret them as drive-relative paths.
  return process.platform === 'win32' &&
    isWindowsAbsolutePathLike(targetPath) &&
    !isWslUncPath(targetPath)
    ? win32.toNamespacedPath(targetPath)
    : targetPath
}

// Node deletion uses Win32 long paths even after Git has verified the target.
export const toHostRemovalPath = toHostFilesystemPath

/** Recursively remove a host directory tree, retrying transient Windows locks as whole passes. */
export async function removeHostTree(
  targetPath: string,
  options: {
    signal?: AbortSignal
    beforeAttempt?: () => Promise<boolean>
    identifyBlockingProcesses?: boolean
  } = {}
): Promise<void> {
  const { signal, beforeAttempt, identifyBlockingProcesses = false } = options
  try {
    await removeTree(toHostRemovalPath(targetPath), {
      signal,
      rm: beforeAttempt
        ? async (path, rmOptions) => {
            if (!(await beforeAttempt())) {
              return
            }
            signal?.throwIfAborted()
            await rm(path, rmOptions)
          }
        : rm
    })
  } catch (error) {
    throw identifyBlockingProcesses
      ? await describeRemovalFailureWithProcesses(error, targetPath, signal)
      : describeRemovalFailure(error)
  }
}

/**
 * Delete the checkout's children, leaving the marker alone.
 *
 * Returns the failure a Windows transient-lock retry can still clear; the caller owns the target path
 * and decides what that means for the registration. Anything else aborts the delete at once.
 */
async function deleteHostChildren(
  root: string,
  names: readonly string[]
): Promise<PromiseRejectedResult | undefined> {
  const results = await Promise.allSettled(
    names.map((name) => rm(join(root, name), { recursive: true, force: true }))
  )
  const failures = results.filter(
    (result): result is PromiseRejectedResult => result.status === 'rejected'
  )
  const failure = failures.find(({ reason }) => !isToleratedChildFailure(reason))
  if (failure) {
    throw failure.reason
  }
  return failures.find(({ reason }) => isToleratedChildFailure(reason))
}

function isToleratedChildFailure(error: unknown): boolean {
  const code = error instanceof Error && 'code' in error ? String(error.code) : ''
  return TOLERATED_CHILD_FAILURES.includes(code)
}

// Name the file the OS refused, preferring a held handle over the parent's "directory not empty".
function blockingFileOf(failures: PromiseRejectedResult[]): string | undefined {
  const busy = failures.find(({ reason }) => getErrorCode(reason) === 'EBUSY') ?? failures[0]
  return blockingPathOf(busy?.reason)
}

function blockingPathOf(error: unknown): string | undefined {
  const path = error instanceof Error && 'path' in error ? error.path : undefined
  return path === undefined ? undefined : stripWin32LongPathPrefix(String(path))
}

function orNullIfMissing<T>(promise: Promise<T>): Promise<T | null> {
  return promise.catch((error: unknown) => {
    const code = getErrorCode(error)
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return null
    }
    throw error
  })
}

async function inspectHostDirectoryRoot(
  root: string,
  targetPath: string,
  expected?: { dev?: bigint; ino?: bigint } | string,
  checkoutRootId?: string
): Promise<{ dev?: bigint; ino?: bigint } | null> {
  const entry =
    process.platform === 'darwin' && checkoutRootId
      ? await inspectFinderCleanupRoot(root, checkoutRootId)
      : await orNullIfMissing(lstatBigInt(root))
  if (!entry) {
    return null
  }
  if (
    !entry.isDirectory() ||
    (typeof entry.isSymbolicLink === 'function' && entry.isSymbolicLink())
  ) {
    throw new Error(`Refusing to delete unregistered worktree path: ${targetPath}`)
  }
  const expectedKey =
    typeof expected === 'string'
      ? expected
      : expected?.ino !== undefined
        ? `${expected.dev}:${expected.ino}`
        : undefined
  if (expectedKey && entry.ino !== undefined && `${entry.dev}:${entry.ino}` !== expectedKey) {
    throw differentCheckoutAtPathError(targetPath)
  }
  return entry
}

/** Carries a lock error past the retry loop, which would repeat the whole pass for it. */
class HalfDeletedCheckout extends Error {
  constructor(readonly reason: unknown) {
    super('The checkout was only partly deleted')
  }
}

/** Keep checkout proof out of recursive walks; one shared budget covers children and the final rmdir. */
export async function removeHostCheckout(
  targetPath: string,
  authorize: (checkClean: boolean) => Promise<boolean>,
  signal?: AbortSignal,
  verifyBeforeChildDelete?: () => Promise<boolean>,
  expectedRoot?: { dev?: bigint; ino?: bigint },
  stopAfterHalfDelete?: () => Promise<boolean>
): Promise<void> {
  const root = toHostRemovalPath(targetPath)
  let initialRoot = expectedRoot
  let markerGone = false
  let checkClean = true
  try {
    await removeTree(root, {
      signal,
      rm: async () => {
        if (markerGone) {
          await authorize(false)
        } else {
          // Before the clean check, so a long walk leaves no gap for an edit between that check and the delete.
          await assertNothingHeldOnWindows(root, signal)
          markerGone = !(await authorize(checkClean))
          if (!markerGone) {
            const currentRoot = await inspectHostDirectoryRoot(root, targetPath, initialRoot)
            if (!currentRoot) {
              return
            }
            initialRoot ??= currentRoot
            const names = await namesExceptCheckoutMarker(root)
            if (!(await inspectHostDirectoryRoot(root, targetPath, initialRoot))) {
              return
            }
            if (verifyBeforeChildDelete) {
              markerGone = !(await verifyBeforeChildDelete())
            }
            if (!markerGone) {
              try {
                // Only the first pass can be clean: it deletes these children, so a later check reads our own work as changes.
                checkClean = false
                const blocking = await deleteHostChildren(root, names)
                if (blocking) {
                  // The marker stays in place, so Git can still release the registration for this folder.
                  // Retried as a transient lock: a pass that changed nothing is still cheaper than a
                  // leftover folder, and the authorized Git round-trip below is skipped until it clears.
                  throw new LeftoverCheckoutFolderError({
                    path: targetPath,
                    blockingFile: blockingFileOf([blocking])
                  })
                }
                // Child promises settled; their internal Node sibling walks may still be running.
                markerGone = !(await authorize(false))
                if (!markerGone) {
                  if (!(await inspectHostDirectoryRoot(root, targetPath, initialRoot))) {
                    return
                  }
                  await unlink(join(root, '.git')).catch((error: unknown) => {
                    if (getErrorCode(error) !== 'ENOENT') {
                      throw error
                    }
                  })
                  markerGone = true
                }
              } catch (error) {
                // The leftover folder is not a half-delete: the caller releases the registration and reports it.
                if (leftoverCheckoutFolderOf(error)) {
                  throw error
                }
                throw (await stopAfterHalfDelete?.()) ? new HalfDeletedCheckout(error) : error
              }
            }
          }
        }
        initialRoot = (await inspectHostDirectoryRoot(root, targetPath, initialRoot)) ?? undefined
        if (!initialRoot) {
          return
        }
        await removeHostEmptyDirectory(root)
      }
    })
  } catch (error) {
    // The caller releases the registration and reports the folder; only the message matters here.
    if (leftoverCheckoutFolderOf(error)) {
      throw error
    }
    const verifyRoot = async () =>
      !initialRoot || Boolean(await inspectHostDirectoryRoot(root, targetPath, initialRoot))
    const reason = error instanceof HalfDeletedCheckout ? error.reason : error
    await handleCheckoutRemovalFailure(root, targetPath, reason, markerGone, verifyRoot, signal)
  }
}

// The volume decides case folding: `.GIT` is the marker only if it is the same file `.git` resolves to.
async function namesExceptCheckoutMarker(root: string): Promise<string[]> {
  const names = await readdir(root)
  if (names.includes('.git')) {
    return names.filter((name) => name !== '.git')
  }
  // A case-folding volume may list the marker under another spelling; only the entry `.git` resolves to is it.
  const marker = await lstatBigInt(join(root, '.git')).catch(() => null)
  const kept: string[] = []
  for (const name of names) {
    if (name.toLowerCase() === '.git' && marker) {
      const entry = await lstatBigInt(join(root, name)).catch(() => null)
      if (entry && entry.ino === marker.ino && entry.dev === marker.dev) {
        continue
      }
    }
    kept.push(name)
  }
  return kept
}

async function inspectHostCheckoutMarker(
  markerPath: string,
  targetPath: string
): Promise<{ identity: string; dev: bigint; ino: bigint } | null> {
  const entry = await orNullIfMissing(lstatBigInt(markerPath))
  if (!entry) {
    return null
  }
  const marker = await orNullIfMissing(readCheckoutMarkerFile(markerPath, entry))
  if (!marker) {
    return null
  }
  if (marker.kind !== 'file') {
    throw differentCheckoutAtPathError(targetPath)
  }
  return { identity: `${marker.gitdir}#${entry.ino}`, dev: entry.dev, ino: entry.ino }
}

/** Delete a checkout Git no longer registers, `.git` last, so a failure keeps the link that proves whose folder it is. */
export async function removeUnregisteredHostCheckout(
  targetPath: string,
  signal?: AbortSignal,
  markerOptions: {
    expectedMarker?: string
    forbidAnyMarker?: boolean
    expectedRoot?: string
    checkoutRootId?: string
    requireMarker?: boolean
    identifyBlockingProcesses?: boolean
  } = {}
): Promise<void> {
  const {
    expectedMarker,
    forbidAnyMarker = false,
    expectedRoot,
    checkoutRootId,
    requireMarker
  } = markerOptions
  const identifyProcesses = markerOptions.identifyBlockingProcesses ?? true
  const root = toHostRemovalPath(targetPath)
  const initialRoot = await inspectHostDirectoryRoot(root, targetPath, expectedRoot, checkoutRootId)
  if (!initialRoot) {
    return
  }

  const markerPath = join(root, '.git')
  const initial = await inspectHostCheckoutMarker(markerPath, targetPath)
  if (
    initial &&
    (forbidAnyMarker || (expectedMarker !== undefined && initial.identity !== expectedMarker))
  ) {
    throw differentCheckoutAtPathError(targetPath)
  }
  if (initial) {
    const verifyMarker = async (): Promise<boolean> => {
      if (!(await inspectHostDirectoryRoot(root, targetPath, initialRoot, checkoutRootId))) {
        return false
      }
      const current = await inspectHostCheckoutMarker(markerPath, targetPath)
      if (!current) {
        return false
      }
      // The identity already carries the inode.
      if (current.dev !== initial.dev || current.identity !== initial.identity) {
        throw differentCheckoutAtPathError(targetPath)
      }
      return true
    }
    await removeHostCheckout(targetPath, verifyMarker, signal, verifyMarker, initialRoot)
    return
  }

  let swept = Boolean(requireMarker)
  const assertMarkerlessRoot = async (): Promise<boolean> => {
    if (!(await inspectHostDirectoryRoot(root, targetPath, initialRoot, checkoutRootId))) {
      return false
    }
    if ((await orNullIfMissing(lstat(markerPath))) !== null) {
      throw differentCheckoutAtPathError(targetPath)
    }
    return true
  }
  try {
    await removeTree(root, {
      signal,
      rm: async () => {
        if (!(await assertMarkerlessRoot())) {
          return
        }
        if (!swept) {
          const names = await namesExceptCheckoutMarker(root)
          if (!(await assertMarkerlessRoot())) {
            return
          }
          const blocking = await deleteHostChildren(root, names)
          if (blocking) {
            // No registration to release and nothing proves whose folder it is, so the raw lock message is the retry advice.
            throw blocking.reason
          }
          swept = true
          if (!(await assertMarkerlessRoot())) {
            return
          }
        }
        await removeHostDirectoryHoldingOnlyDsStore(root, assertMarkerlessRoot)
      }
    })
  } catch (error) {
    const verifyRoot = async () =>
      Boolean(await inspectHostDirectoryRoot(root, targetPath, initialRoot, checkoutRootId))
    await handleCheckoutRemovalFailure(
      root,
      targetPath,
      error,
      swept,
      verifyRoot,
      signal,
      identifyProcesses
    )
  }
}

export async function removeHostEmptyDirectory(targetPath: string): Promise<void> {
  const root = toHostRemovalPath(targetPath)
  try {
    await rmdir(root)
  } catch (error) {
    // Windows rmdir can report ENOENT for an existing regular-file replacement.
    if (getErrorCode(error) === 'ENOENT' && (await orNullIfMissing(lstat(root))) === null) {
      return
    }
    throw error
  }
}

type FinderRoot = Awaited<ReturnType<typeof lstatBigInt>>

// Device numbers can change across boots. Pair the inode with its creation time for retries.
function finderRootId(root: FinderRoot | null): string | undefined {
  return root?.isDirectory() && root.dev > 0n && root.ino > 0n && root.birthtimeNs > 0n
    ? `${root.ino}:${root.birthtimeNs}`
    : undefined
}

export async function readFinderCleanupRootId(targetPath: string): Promise<string | undefined> {
  return finderRootId(await lstatBigInt(resolve(targetPath)).catch(() => null))
}

// Bypass partial-removal recovery without discarding the interrupted removal record.
export class FinderCleanupIdentityRefusal extends CheckoutIdentityRefusal {}

export async function inspectFinderCleanupRoot(
  targetPath: string,
  expected: string
): Promise<FinderRoot | null> {
  const root = await orNullIfMissing(lstatBigInt(resolve(targetPath))).catch(() => undefined)
  if (root === undefined || (root && finderRootId(root) !== expected)) {
    // A new checkout owns this path. Discard the old removal without reading its marker.
    if (root?.isDirectory() && (await orNullIfMissing(lstat(join(targetPath, '.git')))) !== null) {
      throw differentCheckoutAtPathError(targetPath)
    }
    throw new FinderCleanupIdentityRefusal(
      `Orca could not verify the original checkout folder at ${targetPath}. Inspect the folder and move any replacement aside before retrying cleanup.`
    )
  }
  return root
}

const DS_STORE_RETRIES = 3

/** Finder can write `.DS_Store` into a folder mid-delete; anything else in it still fails the rmdir. */
export async function removeHostDirectoryHoldingOnlyDsStore(
  targetPath: string,
  assertRoot: () => Promise<boolean>
): Promise<void> {
  const root = toHostRemovalPath(targetPath)
  for (let retries = 0; ; retries += 1) {
    if (process.platform === 'darwin' && !(await assertRoot())) {
      return
    }
    try {
      await removeHostEmptyDirectory(root)
      return
    } catch (error) {
      if (
        process.platform !== 'darwin' ||
        getErrorCode(error) !== 'ENOTEMPTY' ||
        retries >= DS_STORE_RETRIES
      ) {
        throw error
      }
      if (!(await assertRoot())) {
        return
      }
      if (!(await clearLoneDsStore(root, assertRoot))) {
        throw error
      }
    }
  }
}

async function clearLoneDsStore(
  root: string,
  assertRoot: () => Promise<boolean>
): Promise<boolean> {
  try {
    const names = await readdir(root)
    if (names.length === 0) {
      return true
    }
    if (names.length > 1 || names[0] !== '.DS_Store') {
      return false
    }
    const dsStorePath = join(root, '.DS_Store')
    const entry = await orNullIfMissing(lstat(dsStorePath))
    if (!entry) {
      return true
    }
    if (!entry.isFile() || !(await assertRoot())) {
      return false
    }
    await orNullIfMissing(unlink(dsStorePath))
    return true
  } catch (error) {
    if (error instanceof CheckoutIdentityRefusal) {
      throw error
    }
    return false
  }
}

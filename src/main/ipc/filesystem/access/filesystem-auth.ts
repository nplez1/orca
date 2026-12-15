import { resolve, dirname, basename } from 'node:path'
import { realpathSync } from 'node:fs'
import type { RuntimeStore } from '../../../runtime/construction/runtime-store-contract'
import { lstatWithoutArchiveLock } from '../../../filesystem/asar-transparent-fs'
import {
  realpathAcrossWslDriveMount,
  windowsFsPath
} from '../../../wsl/filesystem/wsl-unc-drive-fs-path'
import { PATH_OUTSIDE_ALLOWED_DIRECTORIES } from '../../../../shared/file-access/local-file-access'
import { getAllowedRoots } from './filesystem-allowed-roots'
import { assertWslBridgePathOnline } from '../../../wsl/filesystem/wsl-unc-access-gate'
import {
  isDescendantOrEqual,
  isDescendantOrEqualAsync,
  isDescendantOrEqualExact,
  isDescendantOrEqualToAnyAsync,
  isENOENT,
  normalizeExistingPath
} from '../../../filesystem/local-file-io/filesystem-path-containment'
import {
  ensureAuthorizedRootsCache,
  isPathAllowedByCanonicalRegisteredRoot,
  isRegisteredWorktreePath
} from '../../worktrees/removal/registered-worktree-roots-cache'

export const PATH_ACCESS_DENIED_MESSAGE = `${PATH_OUTSIDE_ALLOWED_DIRECTORIES}. If this blocks a legitimate workflow, please file a GitHub issue.`
// Why: authorized external paths accumulate all session; LRU-bound the set. Safe to evict because every caller re-authorizes before operating.
export const AUTHORIZED_EXTERNAL_PATHS_MAX = 4096
const authorizedExternalPaths = new Set<string>()

function rememberAuthorizedExternalPath(path: string): void {
  // Delete-then-add makes re-authorized paths most-recent so LRU eviction sheds only the oldest untouched entries.
  authorizedExternalPaths.delete(path)
  authorizedExternalPaths.add(path)
  while (authorizedExternalPaths.size > AUTHORIZED_EXTERNAL_PATHS_MAX) {
    const oldest = authorizedExternalPaths.keys().next().value
    if (oldest === undefined) {
      break
    }
    authorizedExternalPaths.delete(oldest)
  }
}

/**
 * A path main holds a grant for, beyond the allowed roots: app-owned folders and picker-approved
 * ones, which the desktop reads and writes without declaring an access kind of their own.
 */
export function authorizeExternalPath(targetPath: string): void {
  const resolvedTarget = resolve(targetPath)
  rememberAuthorizedExternalPath(resolvedTarget)
  try {
    // Why: macOS canonicalizes /tmp to /private/tmp during read authorization.
    rememberAuthorizedExternalPath(realpathSync(resolvedTarget))
  } catch {}
}

/** Lazily share allowed roots across every check in one authorization. */
type AllowedRootsSnapshot = {
  /** Roots whose own links may be followed; exact roots are excluded. */
  getCanonicalizable: () => Promise<readonly string[]>
  /** Matched as spelled only: the Unicode-identity fallback would stat through a swapped root link. */
  exactRoots: readonly string[]
}

function createAllowedRootsSnapshot(
  store: RuntimeStore,
  extraRoots: readonly string[] = [],
  exactRoots: readonly string[] = []
): AllowedRootsSnapshot {
  let roots: Promise<readonly string[]> | undefined
  const getCanonicalizable = () =>
    (roots ??= getAllowedRoots(store).then((found) => [...found, ...extraRoots]))
  return { getCanonicalizable, exactRoots }
}

export async function isPathAllowed(
  targetPath: string,
  store: RuntimeStore,
  allowedRoots?: AllowedRootsSnapshot
): Promise<boolean> {
  const resolvedTarget = resolve(targetPath)
  if (authorizedExternalPaths.has(resolvedTarget)) {
    return true
  }
  for (const authorizedPath of authorizedExternalPaths) {
    if (isDescendantOrEqual(resolvedTarget, authorizedPath)) {
      return true
    }
  }
  if (
    (allowedRoots?.exactRoots ?? []).some((root) => isDescendantOrEqualExact(resolvedTarget, root))
  ) {
    return true
  }
  return isDescendantOrEqualToAnyAsync(
    resolvedTarget,
    await (allowedRoots?.getCanonicalizable() ?? getAllowedRoots(store))
  )
}

export type ResolveAuthorizedPathOptions = {
  /** Canonicalize parents but preserve the leaf so delete/rename act on a symlink, not its destination. */
  preserveSymlink?: boolean
  /** Roots one caller owns outside the store (desktop: floating workspace; runtime: chat scratch). */
  extraRoots?: readonly string[]
  /** Roots that must contain the real target as spelled; a root later replaced by a link drops out. */
  exactRoots?: readonly string[]
}

export async function resolveAuthorizedPath(
  targetPath: string,
  store: RuntimeStore,
  options: ResolveAuthorizedPathOptions = {}
): Promise<string> {
  const resolvedTarget = resolve(targetPath)
  // An offline bridge project's files aren't read or written through the bridge (slice 10).
  assertWslBridgePathOnline(resolvedTarget)
  // Reuse store-derived roots while fully checking each candidate.
  const allowedRoots = createAllowedRootsSnapshot(store, options.extraRoots, options.exactRoots)
  if (!(await isPathAllowedIncludingRegisteredWorktrees(resolvedTarget, store, { allowedRoots }))) {
    throw new Error(PATH_ACCESS_DENIED_MESSAGE)
  }

  if (options.preserveSymlink) {
    // Canonicalize the parent so ancestor symlinks can't redirect outside allowed roots, but keep the leaf so delete/rename act on the link itself.
    let realParent: string
    try {
      realParent = await realpathAcrossWslDriveMount(dirname(resolvedTarget))
    } catch (error) {
      if (isENOENT(error)) {
        return resolveAuthorizedMissingPath(resolvedTarget, store, allowedRoots)
      }
      throw error
    }
    const candidateTarget = resolve(realParent, basename(resolvedTarget))
    if (
      !(await isPathAllowedIncludingRegisteredWorktrees(candidateTarget, store, {
        canonicalSourcePath: resolvedTarget,
        allowedRoots
      }))
    ) {
      throw new Error(PATH_ACCESS_DENIED_MESSAGE)
    }
    return candidateTarget
  }

  try {
    // Normalize Windows/WSL realpath output before comparing allow-list roots.
    const realTarget = resolve(await realpathAcrossWslDriveMount(resolvedTarget))
    if (
      !(await isPathAllowedIncludingRegisteredWorktrees(realTarget, store, {
        canonicalSourcePath: resolvedTarget,
        allowedRoots
      }))
    ) {
      throw new Error(PATH_ACCESS_DENIED_MESSAGE)
    }
    return realTarget
  } catch (error) {
    if (!isENOENT(error)) {
      throw error
    }
    return resolveAuthorizedMissingPath(resolvedTarget, store, allowedRoots)
  }
}

async function resolveAuthorizedMissingPath(
  resolvedTarget: string,
  store: RuntimeStore,
  allowedRoots: AllowedRootsSnapshot
): Promise<string> {
  let existingAncestor = resolvedTarget
  const missingSegments: string[] = []

  while (true) {
    try {
      const realAncestor = await realpathAcrossWslDriveMount(existingAncestor)
      const candidateTarget = resolve(realAncestor, ...missingSegments)
      if (
        !(await isPathAllowedIncludingRegisteredWorktrees(candidateTarget, store, {
          canonicalSourcePath: resolvedTarget,
          allowedRoots
        }))
      ) {
        throw new Error(PATH_ACCESS_DENIED_MESSAGE)
      }
      return candidateTarget
    } catch (error) {
      if (!isENOENT(error)) {
        throw error
      }
      if (await isSymlink(existingAncestor)) {
        // Writes create dangling-link targets that realpath cannot authorize.
        throw new Error(PATH_ACCESS_DENIED_MESSAGE)
      }
      const parent = dirname(existingAncestor)
      if (parent === existingAncestor) {
        throw error
      }
      // Canonicalize the nearest existing ancestor to catch symlink escapes through missing parents.
      missingSegments.unshift(basename(existingAncestor))
      existingAncestor = parent
    }
  }
}

async function isSymlink(path: string): Promise<boolean> {
  try {
    // A UNC drive-mount path opens only through its drive path; lstat there still sees links.
    return (await lstatWithoutArchiveLock(windowsFsPath(path))).isSymbolicLink()
  } catch (error) {
    if (isENOENT(error)) {
      return false
    }
    throw error
  }
}

async function isPathAllowedIncludingRegisteredWorktrees(
  targetPath: string,
  store: RuntimeStore,
  options: { canonicalSourcePath?: string; allowedRoots?: AllowedRootsSnapshot } = {}
): Promise<boolean> {
  if (await isPathAllowed(targetPath, store, options.allowedRoots)) {
    return true
  }

  if (await isRegisteredWorktreePath(targetPath, store)) {
    return true
  }

  if (
    await isPathAllowedByCanonicalAllowedRoot(
      targetPath,
      options.canonicalSourcePath,
      store,
      options.allowedRoots
    )
  ) {
    return true
  }

  if (
    await isPathAllowedByCanonicalRegisteredRoot(targetPath, options.canonicalSourcePath, store)
  ) {
    return true
  }

  await ensureAuthorizedRootsCache(store)

  // Reuse git-trusted registered roots without spawning git worktree list on each read.
  return (
    (await isRegisteredWorktreePath(targetPath, store)) ||
    (await isPathAllowedByCanonicalRegisteredRoot(targetPath, options.canonicalSourcePath, store))
  )
}

async function isPathAllowedByCanonicalAllowedRoot(
  targetPath: string,
  sourcePath: string | undefined,
  store: RuntimeStore,
  allowedRoots?: AllowedRootsSnapshot
): Promise<boolean> {
  if (!sourcePath) {
    return false
  }
  for (const root of await (allowedRoots?.getCanonicalizable() ?? getAllowedRoots(store))) {
    const resolvedRoot = resolve(root)
    if (!(await isDescendantOrEqualAsync(sourcePath, resolvedRoot))) {
      continue
    }
    // Resolve macOS /var symlinks only for the matching root, not every repo.
    const canonicalRoot = await normalizeExistingPath(resolvedRoot)
    if (await isDescendantOrEqualAsync(targetPath, canonicalRoot)) {
      return true
    }
  }
  return false
}

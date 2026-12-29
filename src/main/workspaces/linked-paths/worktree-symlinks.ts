import { lstat, stat, unlink } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { SkippedWorktreeCopyPath } from './worktree-include-copy-budget'
import { isFileMissing } from '#shared/errors/errno-code'
import { realpathAcrossWslDriveMount } from '../../wsl/filesystem/wsl-unc-drive-fs-path'
// upward-import-ok: fork staging pipeline lives under ipc; moving it is tracked.
import { materializeWorktreePaths as materializeWorktreePathsThroughPublisher } from '../../ipc/worktree-path-materializer'
// upward-import-ok: fork publisher module lives under ipc; moving it is tracked.
import {
  worktreeSymlinkTypeCandidates,
  type WorktreeLinkedPathOptions,
  type WorktreeMaterializeMode
} from '../../ipc/worktree-path-publisher'
import { getSafeRelativePath } from '../../git/worktrees/content-paths/worktree-symlink-detection'
import { resolveContainedTargetParent } from './worktree-target-containment'

// upward-import-ok: fork publisher module lives under ipc; moving it is tracked.
export type { WorktreeLinkedPathOptions } from '../../ipc/worktree-path-publisher'
export { worktreeSymlinkTypeCandidates }

async function linkedDirectoriesOf(
  worktreePath: string,
  paths: readonly string[]
): Promise<string[]> {
  const linked: string[] = []
  for (const rawPath of paths) {
    const safePath = getSafeRelativePath(rawPath)
    if (!safePath.safe) {
      continue
    }
    const target = resolve(worktreePath, safePath.rel)
    try {
      if ((await lstat(target)).isSymbolicLink() && (await stat(target)).isDirectory()) {
        linked.push(safePath.rel)
      }
    } catch {
      // A missing or unreadable target is simply not a link this pass created.
    }
  }
  return linked
}

export async function createWorktreeLinkedPaths(
  primaryPath: string,
  worktreePath: string,
  paths: readonly string[],
  options: WorktreeLinkedPathOptions = {}
): Promise<string[]> {
  await materializeWorktreePathsThroughPublisher(primaryPath, worktreePath, paths, 'link', options)
  return linkedDirectoriesOf(worktreePath, paths)
}

/** Copy includes independently, isolate per-path failures, and report budget refusals to the creator. */
export async function createWorktreeCopiedPaths(
  primaryPath: string,
  worktreePath: string,
  paths: readonly string[],
  options: WorktreeLinkedPathOptions = {}
): Promise<SkippedWorktreeCopyPath[]> {
  return await materializeWorktreePathsThroughPublisher(
    primaryPath,
    worktreePath,
    paths,
    'copy',
    options
  )
}

/** Shared directories materialize by the requested mode (link, share, copy or apfs-only); cloning would defeat one-install-for-all dependency sharing. */
export async function createWorktreeSharedPaths(
  primaryPath: string,
  worktreePath: string,
  paths: readonly string[],
  options: WorktreeLinkedPathOptions = {}
): Promise<string[]> {
  const mode: WorktreeMaterializeMode =
    options.sharedDirectoriesMode === 'apfs-symlink'
      ? 'link'
      : options.sharedDirectoriesMode === 'apfs-copy'
        ? 'copy'
        : options.sharedDirectoriesMode === 'apfs-only'
          ? 'apfs-only'
          : 'share'
  const failedPaths: string[] = []
  await materializeWorktreePathsThroughPublisher(
    primaryPath,
    worktreePath,
    paths,
    mode,
    options,
    options.sharedDirectoriesMode === 'apfs-copy',
    failedPaths
  )
  return failedPaths
}

export async function removeWorktreeLinkedPaths(
  worktreePath: string,
  paths: readonly string[]
): Promise<void> {
  const canonicalWorktreeRoot = await realpathAcrossWslDriveMount(worktreePath)
    .then((p) => resolve(p))
    .catch(() => null)
  if (!canonicalWorktreeRoot) {
    return
  }
  for (const rawPath of paths) {
    const safePath = getSafeRelativePath(rawPath)
    if (!safePath.safe) {
      continue
    }
    if (
      (await resolveContainedTargetParent(worktreePath, canonicalWorktreeRoot, safePath.rel, {
        requireExisting: true
      })) === null
    ) {
      continue
    }
    const target = resolve(worktreePath, safePath.rel)
    try {
      const entry = await lstat(target)
      if (entry.isSymbolicLink()) {
        await unlink(target)
      }
    } catch (error) {
      if (!isFileMissing(error)) {
        console.error(`[worktree-symlinks] Failed to remove "${safePath.rel}" (${target}):`, error)
      }
    }
  }
}

/** Unlink configured symlinks before Git removal so shared paths do not look untracked. */
export async function removeWorktreeSymlinks(
  worktreePath: string,
  paths: readonly string[]
): Promise<void> {
  await removeWorktreeLinkedPaths(worktreePath, paths)
}

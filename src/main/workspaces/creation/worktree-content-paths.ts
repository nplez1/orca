import { lstat } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { Repo } from '#shared/repository/repo-types'
import type { LocalGitExecOptions } from '../../git/refs/resolution/repo-default-base-ref'
import { excludeSharedDirectoryLinks } from '../../git/worktrees/content-paths/shared-link-excludes'
import { resolveWorktreeIncludePaths } from '../../git/worktrees/content-paths/worktree-include-file'
import { resolveWorktreeSharedDirectories } from '../../git/worktrees/content-paths/worktree-shared-directories'
import { formatWorktreeSharedDirectoriesWarning } from '../../git/worktree-shared-directories-warning'
// upward-import-ok: fork staging pipeline lives under ipc; moving it is tracked.
import { materializeWorktreePaths } from '../../ipc/worktree-path-materializer'
import { formatWorktreeIncludeCopyWarning } from '../linked-paths/worktree-include-copy-budget'
import {
  createWorktreeCopiedPaths,
  createWorktreeLinkedPaths
} from '../linked-paths/worktree-symlinks'
import type { WorktreeCreateTimingRecorder } from './worktree-create-timing'

/** Repo-configured files a fresh checkout lacks: symlinks, shared directories and .worktreeinclude copies. */
export async function materializeWorktreeContentPaths(
  repo: Repo,
  worktreePath: string,
  localWorktreeGitOptions: LocalGitExecOptions,
  timing: Pick<WorktreeCreateTimingRecorder, 'time'>
): Promise<{ materializationWarning?: string }> {
  const linkedDirectories: string[] = []
  if ((repo.symlinkPaths ?? []).length > 0) {
    linkedDirectories.push(
      ...(await timing.time('create_symlinks', () =>
        createWorktreeLinkedPaths(repo.path, worktreePath, repo.symlinkPaths ?? [])
      ))
    )
  }
  // These discoveries are read-only; overlap them, but keep the shared-path
  // mutation ahead of include copies below.
  const [sharedDirectories, worktreeIncludePaths] = await Promise.all([
    timing.time('resolve_shared_directories', () =>
      resolveWorktreeSharedDirectories(repo.path, localWorktreeGitOptions)
    ),
    timing.time('resolve_worktreeinclude', () =>
      resolveWorktreeIncludePaths(repo.path, localWorktreeGitOptions)
    )
  ])
  const materializationWarnings: string[] = []
  if (sharedDirectories.length > 0) {
    const mode =
      repo.sharedDirectoriesMode === 'apfs-symlink'
        ? 'link'
        : repo.sharedDirectoriesMode === 'apfs-copy'
          ? 'copy'
          : repo.sharedDirectoriesMode === 'apfs-only'
            ? 'apfs-only'
            : 'share'
    const failedSharedDirectories: string[] = []
    await timing.time('create_shared_directories', () =>
      materializeWorktreePaths(
        repo.path,
        worktreePath,
        sharedDirectories,
        mode,
        { sharedDirectoriesMode: repo.sharedDirectoriesMode },
        repo.sharedDirectoriesMode === 'apfs-copy',
        failedSharedDirectories
      )
    )
    for (const sharedDirectory of sharedDirectories) {
      const target = resolve(worktreePath, sharedDirectory)
      if (
        await lstat(target).then(
          (stats) => stats.isSymbolicLink(),
          () => false
        )
      ) {
        linkedDirectories.push(sharedDirectory)
      }
    }
    const sharedDirectoriesWarning = formatWorktreeSharedDirectoriesWarning(failedSharedDirectories)
    if (sharedDirectoriesWarning) {
      console.warn(`[worktree-shared-directories] ${sharedDirectoriesWarning}`)
      materializationWarnings.push(sharedDirectoriesWarning)
    }
  }
  await excludeSharedDirectoryLinks(
    repo.path,
    worktreePath,
    linkedDirectories,
    localWorktreeGitOptions
  )
  if (worktreeIncludePaths.length === 0) {
    const materializationWarning = materializationWarnings.join(' ')
    return materializationWarning ? { materializationWarning } : {}
  }
  const skippedIncludePaths = await timing.time('copy_worktreeinclude', () =>
    createWorktreeCopiedPaths(repo.path, worktreePath, worktreeIncludePaths)
  )
  const includeCopyWarning = formatWorktreeIncludeCopyWarning(skippedIncludePaths)
  if (includeCopyWarning) {
    console.warn(`[worktree-include] ${includeCopyWarning}`)
    materializationWarnings.push(includeCopyWarning)
  }
  const materializationWarning = materializationWarnings.join(' ')
  return materializationWarning ? { materializationWarning } : {}
}

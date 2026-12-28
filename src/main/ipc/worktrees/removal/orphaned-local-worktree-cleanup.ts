import type { ExecutionHostId } from '../../../../shared/execution-host/execution-host'
import type { GitPushTarget } from '../../../../shared/worktree/types'
import type { LocalProjectWorktreeGitOptions } from '../../../workspaces/execution-host/project-runtime-git-options'
import { removeMissingWorktreeRegistration } from '../../../git/worktrees/removal/worktree-removal'
import { cleanupLocalOrphanedWorktreeDirectory } from '../../../workspaces/removal/local-orphaned-worktree-cleanup'
import { cleanupUnusedWorktreePushTargetRemote } from '../../../git/remotes/worktree-push-target-reconciliation'
import { preservedBranchCleanupScopeKey } from '../../../../shared/git/branches/preserved-branch-cleanup'
import type { WorktreeIpcContext } from '../worktree-ipc-context'
import { preservedBranchCleanupByScope } from '../../../workspaces/removal/execution/preserved-branch-cleanup'
import { removeDeletedCheckoutMetadataAndTransientState } from '../../../workspaces/removal/execution/worktree-removal-ownership'

/**
 * Finishes a removal Git refused because it no longer tracks the worktree: the directory, the
 * stale admin record, the push-target remote, and the metadata all have to go, or `git worktree
 * remove` failed with nothing left to remove it.
 * @returns `skipPurge` when a checkout was re-registered at the path after the trash rename.
 */
export async function cleanupOrphanedLocalWorktreeRemoval(args: {
  context: WorktreeIpcContext
  canonicalWorktreePath: string
  removalHostId: ExecutionHostId
  removedPushTarget: GitPushTarget | undefined
  localWorktreeGitOptions: LocalProjectWorktreeGitOptions
  repoPath: string
  worktreeId: string
  snapshotPruneBatchId?: string
  signal?: AbortSignal
  markerOptions?: { expectedMarker?: string; forbidAnyMarker?: boolean }
  onTrashed?: (trashPath: string) => Promise<void>
  isCheckoutReplaced?: () => Promise<boolean>
}): Promise<{ skipPurge: boolean }> {
  const { store, runtime } = args.context
  console.warn(
    `[worktrees] Orphaned worktree detected at ${args.canonicalWorktreePath}, cleaning up`
  )
  await cleanupLocalOrphanedWorktreeDirectory(
    args.repoPath,
    args.canonicalWorktreePath,
    args.localWorktreeGitOptions,
    null,
    (path) => runtime.parts.commands.closeFileWatchersForRemoval(path),
    args.signal,
    args.markerOptions,
    args.onTrashed
  )
  // Why not `git worktree prune`: remove failed so git still tracks this entry, and a repo-wide prune
  // would also unregister every other worktree whose folder is missing, e.g. on an unmounted volume.
  await removeMissingWorktreeRegistration(
    args.repoPath,
    args.canonicalWorktreePath,
    args.localWorktreeGitOptions
  ).catch(() => {})
  const skipPurge = (await args.isCheckoutReplaced?.()) ?? false
  if (skipPurge) {
    return { skipPurge }
  }
  await cleanupUnusedWorktreePushTargetRemote(
    args.repoPath,
    args.worktreeId,
    {
      pushTarget: args.removedPushTarget,
      instanceId: args.context.store.getWorktreeMeta(args.worktreeId)?.instanceId
    },
    store,
    args.localWorktreeGitOptions
  )
  runtime.parts.workspaces.clearOptimisticReconcileToken(args.worktreeId)
  // Why the deleted-checkout purge: the directory above is gone, so a trusted path left behind would
  // pre-trust whatever worktree is created there next.
  await removeDeletedCheckoutMetadataAndTransientState(
    { store, runtime },
    args.worktreeId,
    args.removalHostId,
    args.snapshotPruneBatchId
  )
  preservedBranchCleanupByScope.delete(
    preservedBranchCleanupScopeKey({
      worktreeId: args.worktreeId,
      hostId: args.removalHostId
    })
  )
  // Why no cache invalidation here: the caller owns it, and upstream scoped it to the repo
  // (`invalidateAuthorizedRootsCacheForRepo`). A global clear here re-invalidated every repo's
  // allowlist on one orphan removal, which is the narrower call upstream replaced.
  return { skipPurge }
}

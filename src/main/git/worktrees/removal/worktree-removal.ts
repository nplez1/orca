import { lstat } from 'node:fs/promises'
import { gitEnvWithoutYesNoPrompt } from '../../command-runner/git-environment/git-no-prompt-env'
import type { RemoveWorktreeResult } from '../../../../shared/worktree/create-types'
import {
  assertWorktreeUnlockedForRemoval,
  leftoverCheckoutFolderMessage,
  type LeftoverCheckoutFolder
} from '../../../../shared/worktree/removal/removal'
import { windowsLongPathGitArgs } from '../../../../shared/git/compatibility/windows-long-path-git-args'
import { removeUnregisteredHostCheckout } from '../../../filesystem/host-tree-removal'
import { withSpan } from '../../../observability/tracer'
import { parseWslPath } from '../../../wsl/filesystem/unc-path-access'
import { gitExecFileAsync } from '../../command-runner/git-exec-file'
import { pendingWslDriveCheckoutGitRouting } from '../../command-runner/host-routing/wsl-drive-checkout-git-routing'
import { runWithGitReadCacheInvalidation } from '../../source-control/git-read-cache-invalidation'
import { deleteBranchAfterWorktreeRemoval } from './worktree-branch-removal'
import { invalidateWslLinkedWorktreeGitRouting } from '../../command-runner/host-routing/wsl-linked-worktree-git-routing'

import {
  deleteRemoteBranchAfterLocalBranchRemoval,
  resolveRemoteBranchTarget
} from '../../../../shared/worktree/remote-branch-removal'
import {
  type GitWorktreeExecOptions,
  type RemoveWorktreeOptions,
  getErrorCode,
  gitExecOptions,
  normalizeLocalBranchRef
} from '../worktree-operation-options'
import { areWorktreePathsEqual } from '../catalog/worktree-path-comparison'
import { withRepoRefMaintenancePaused } from '../../refs/maintenance/local-repo-ref-maintenance'
import { bumpWorktreeScanGeneration, listWorktrees } from '../catalog/worktree-scan-cache'
import { invalidateSparseCheckoutState } from '../sparse-checkout/worktree-sparse-checkout-cache'
import { runUnderWorktreeDeleteLimit } from './worktree-delete-limit'
import { removeWindowsCheckout, usesNativeWindowsRemoval } from './windows-worktree-removal'
import { listWorktreesStrict } from '../catalog/worktree-listing'
import { isWorktreePathMissing } from '../../../workspaces/removal/worktree-removal-safety'
import { getLocalWorktreePathAccess } from '../../../workspaces/removal/local-worktree-filesystem'
import { runKeyedSerializedOperation } from '../../../../shared/concurrency/keyed-serialized-operations'

const branchCleanupQueueByRepo = new Map<string, Promise<void>>()

export async function removeWorktree(
  repoPath: string,
  worktreePath: string,
  force = false,
  // Reserve forceBranchDelete for failed-creation rollback so user deletes preserve unmerged commits.
  options: RemoveWorktreeOptions = {}
): Promise<RemoveWorktreeResult> {
  const writers: Promise<void>[] = []
  const observe = options.observeChildTermination
  options = removalWorkerOptions({
    ...options,
    observeChildTermination: (terminated, writes) => {
      observe?.(terminated, writes)
      if (writes) {
        writers.push(terminated)
      }
    }
  })
  try {
    // Wait out ref packing before deleting branches; concurrent pruning can finish safely.
    return await withRepoRefMaintenancePaused('worktree-remove', () =>
      runWithGitReadCacheInvalidation(() =>
        performRemoveWorktree(repoPath, worktreePath, force, options)
      )
    )
  } finally {
    await Promise.all(writers)
    invalidateWslLinkedWorktreeGitRouting(worktreePath)
    invalidateSparseCheckoutState(repoPath, worktreePath)
    bumpWorktreeScanGeneration(repoPath)
  }
}

async function performRemoveWorktree(
  repoPath: string,
  worktreePath: string,
  force = false,
  options: RemoveWorktreeOptions = {}
): Promise<RemoveWorktreeResult> {
  const removedWorktree =
    options.knownRemovedWorktree !== undefined
      ? options.knownRemovedWorktree
      : ((await listWorktrees(repoPath, options)).find((worktree) =>
          areWorktreePathsEqual(worktree.path, worktreePath)
        ) ?? null)
  const branchName = normalizeLocalBranchRef(removedWorktree?.branch ?? '')
  const branchHead = removedWorktree?.head ?? ''

  // Enforce locks even for callers that bypass IPC/runtime preflight.
  assertWorktreeUnlockedForRemoval(removedWorktree ?? undefined)

  // Avoid default deadlines during large deletes; preserve Windows long-path support used at creation.
  const longPathArgs = windowsLongPathGitArgs(repoPath)
  const finalizationOptions = {
    ...gitExecOptions(repoPath, options),
    ...gitEnvWithoutYesNoPrompt(),
    admissionExempt: true as const
  }
  const execOptions = {
    ...finalizationOptions,
    ...(options.checkoutDeleteSignal ? { signal: options.checkoutDeleteSignal } : {})
  }
  const args = [...longPathArgs, 'worktree', 'remove']
  if (force) {
    args.push('--force')
  }
  args.push(worktreePath)
  let leftover: LeftoverCheckoutFolder | undefined
  await runUnderWorktreeDeleteLimit(
    async () => {
      // Inside the slot: a checkout swapped in while this request queued must still be refused.
      await options.beforeCheckoutDelete?.()
      if (usesNativeWindowsRemoval(worktreePath, options)) {
        // A folder the OS will not empty is the user's problem; the workspace still gets removed.
        leftover = await removeWindowsCheckout(repoPath, worktreePath, force, {
          ...options,
          knownRemovedWorktree: removedWorktree
        })
        // Release only this administrative entry, and never override a newly acquired Git lock.
        if (
          !leftover &&
          (await listWorktreesStrict(repoPath, options)).some((row) =>
            areWorktreePathsEqual(row.path, worktreePath)
          )
        ) {
          if (!(await isWorktreePathMissing(worktreePath))) {
            throw new Error(
              `Worktree path appeared during deletion: ${worktreePath}. Retry deletion.`
            )
          }
          await gitExecFileAsync(
            [...longPathArgs, 'worktree', 'remove', '--force', '--', worktreePath],
            finalizationOptions
          )
        }
      } else {
        await gitExecFileAsync(args, execOptions)
        await removeCheckoutLeftByGit(worktreePath, options)
      }
    },
    { signal: options.checkoutDeleteSignal }
  )
  const warning = leftover ? leftoverCheckoutFolderMessage(leftover) : undefined

  if (!branchName) {
    return warning ? { warning } : {}
  }
  if (options.deleteBranch === false) {
    // Why: the branch was pinned for preservation, so nothing consumed its upstream and there is
    // no deleted local branch to pair a remote delete with.
    const preserved =
      options.deleteRemoteBranch === true
        ? { remoteBranchCleanup: { status: 'skipped-preserved' as const } }
        : {}
    return warning ? { ...preserved, warning } : preserved
  }

  const branchResult = await deleteBranchOfRemovedWorktree(
    repoPath,
    branchName,
    branchHead,
    options
  )
  return warning ? { ...branchResult, warning } : branchResult
}

function deleteBranchOfRemovedWorktree(
  repoPath: string,
  branchName: string,
  branchHead: string,
  options: RemoveWorktreeOptions
): Promise<RemoveWorktreeResult> {
  // Why its own span: branch cleanup can reach the network (`fetch --prune`), so a stall here reads as
  // `git worktree remove` being slow unless it is timed separately.
  // Why serialized per repo: concurrent removals in one repo race `packed-refs.lock` and the
  // remote-tracking ref locks of `fetch --prune` (#2259); the checkout deletes above need not wait.
  return runKeyedSerializedOperation(branchCleanupQueueByRepo, repoPath, async () => {
    // Why: `git branch -d` deletes `branch.<name>.remote`/`.merge` along with the branch, so the
    // upstream has to be read while it still exists — before the branch cleanup below runs.
    const runGit = (args: string[]): Promise<{ stdout: string }> =>
      gitExecFileAsync(args, gitExecOptions(repoPath, options))
    const remoteBranchTarget =
      options.deleteRemoteBranch === true
        ? await resolveRemoteBranchTarget(runGit, branchName)
        : null

    const branchCleanup = await withSpan('worktree.remove.branch_delete', () =>
      deleteBranchAfterWorktreeRemoval(repoPath, branchName, branchHead, options)
    )
    if (remoteBranchTarget === null) {
      return branchCleanup
    }
    return {
      ...branchCleanup,
      remoteBranchCleanup: await deleteRemoteBranchAfterLocalBranchRemoval({
        runGit,
        branchName,
        target: remoteBranchTarget
      })
    }
  })
}

/** Unregisters one worktree whose path is already gone, without touching other worktrees, dirty files, or locks. */
export async function removeMissingWorktreeRegistration(
  repoPath: string,
  worktreePath: string,
  options: GitWorktreeExecOptions = {}
): Promise<void> {
  const args = [...windowsLongPathGitArgs(repoPath), 'worktree', 'remove', '--', worktreePath]
  const execOptions = {
    ...gitExecOptions(repoPath, options),
    ...gitEnvWithoutYesNoPrompt()
  }
  await pendingWslDriveCheckoutGitRouting(args, execOptions)
  const access = getLocalWorktreePathAccess(options, worktreePath)
  if (!(await isWorktreePathMissing(worktreePath, access.statPath))) {
    throw new Error(`Worktree path appeared during deletion: ${worktreePath}. Retry deletion.`)
  }
  await gitExecFileAsync(args, execOptions)
}

/** Unregister a stale worktree entry and clean up the branch only after the caller verifies the checkout is gone. */
export async function finishUnregisteredWorktreeRemoval(
  repoPath: string,
  worktreePath: string,
  branch: { name: string; head: string } | null,
  assertCheckoutGone: () => Promise<void>,
  options: RemoveWorktreeOptions = {}
): Promise<RemoveWorktreeResult> {
  const writers: Promise<void>[] = []
  const observe = options.observeChildTermination
  options = removalWorkerOptions({
    ...options,
    observeChildTermination: (terminated, writes) => {
      observe?.(terminated, writes)
      if (writes) {
        writers.push(terminated)
      }
    }
  })
  try {
    await assertCheckoutGone()
    await removeMissingWorktreeRegistration(repoPath, worktreePath, options).catch(
      (error: unknown) =>
        console.warn(`[git] targeted worktree remove failed for ${worktreePath}`, error)
    )
    return await deleteBranchOfUnregisteredWorktree(repoPath, worktreePath, branch, options)
  } finally {
    await Promise.all(writers)
  }
}

/** Clean up an unregistered checkout's branch using normal preservation rules, without deleting files. */
export async function deleteBranchOfUnregisteredWorktree(
  repoPath: string,
  worktreePath: string,
  branch: { name: string; head: string } | null,
  options: RemoveWorktreeOptions = {}
): Promise<RemoveWorktreeResult> {
  const writers: Promise<void>[] = []
  const observe = options.observeChildTermination
  options = removalWorkerOptions({
    ...options,
    observeChildTermination: (terminated, writes) => {
      observe?.(terminated, writes)
      if (writes) {
        writers.push(terminated)
      }
    }
  })
  try {
    if (!branch?.name || !(await localBranchExists(repoPath, branch.name, options))) {
      return {}
    }
    return await withRepoRefMaintenancePaused('worktree-remove', () =>
      deleteBranchOfRemovedWorktree(repoPath, branch.name, branch.head, options)
    )
  } finally {
    await Promise.all(writers)
    invalidateSparseCheckoutState(repoPath, worktreePath)
    bumpWorktreeScanGeneration(repoPath)
  }
}

function removalWorkerOptions(options: RemoveWorktreeOptions): RemoveWorktreeOptions {
  // uv_spawn can block even for async Git; keep native process creation off Electron's UI loop.
  return process.platform === 'darwin' ? { ...options, spawnOnWorkerThread: true } : options
}

export async function localBranchExists(
  repoPath: string,
  branchName: string,
  options: RemoveWorktreeOptions
): Promise<boolean> {
  try {
    await gitExecFileAsync(
      ['show-ref', '--verify', '--quiet', '--', `refs/heads/${branchName}`],
      gitExecOptions(repoPath, options)
    )
    return true
  } catch {
    return false
  }
}

// Git can exit 0 leaving the emptied checkout directory; finish that accepted delete.
async function removeCheckoutLeftByGit(
  worktreePath: string,
  options: RemoveWorktreeOptions
): Promise<void> {
  // WSL-owned checkouts must be removed inside the distro.
  if (options.wslDistro || parseWslPath(worktreePath)) {
    return
  }
  try {
    await lstat(worktreePath)
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') {
      return
    }
    throw error
  }
  // Git removed the accepted checkout; files here now cannot be told from a folder recreated in place.
  await removeUnregisteredHostCheckout(worktreePath, options.checkoutDeleteSignal, {
    forbidAnyMarker: true,
    requireMarker: true
  })
}

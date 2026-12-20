import {
  hasExplicitWorkspaceReviewSelection,
  getWorkspaceReviewPersistenceUpdates
} from './workspace-attachment-review-selection'
import {
  getWorkspaceAttachments,
  normalizeWorkspaceAttachmentUpdate
} from '../../../../../../shared/workspace-attachments/workspace-attachments'
import { normalizeGitHubPRSuppressionUpdate } from '../../../../../../shared/worktree/hosted-review/github-pr-suppression'
import { translate } from '@/i18n/i18n'
import { isPositiveHostedReviewNumber } from '../../../../../../shared/source-control/hosted-review/hosted-review-contracts'
import { displayNameUpdatePinsLabel } from '../../../../../../shared/worktree/metadata/display-name-provenance'
import { parseWorkspaceKey } from '../../../../../../shared/workspace/identity/workspace-scope'
import { findKnownWorktreeById } from '../listing/detected-worktree-meta'
import { ORCA_SIDEBAR_INPUTS_IS_MAIN } from '../../../../../../shared/sidebar-list/feed/sidebar-inputs-switch'
import { getRepoIdFromWorktreeId } from '../../../../../../shared/worktree/id'
import {
  bumpHostedReviewLinkMutationGeneration,
  hasChangedHostedReviewLinkUpdates,
  hasHostedReviewLinkUpdates
} from './hosted-review-link-mutation'
import {
  getHostedReviewPushTargetLookup,
  resolveGitHubReviewPushTarget
} from './hosted-review-push-target'
import { persistWorktreeMeta } from './worktree-meta-persist'
import { planWorktreeRename, settleWorktreeRename } from './worktree-rename-across-hosts'
import { updateFolderWorkspaceMeta } from './folder-workspace-meta-update'
import { refreshHostedReviewAfterMetaUpdate } from './refresh-hosted-review-after-meta-update'
import { buildWorktreeMetaStateUpdate } from './worktree-meta-state-update'
import { withPendingSidebarRowWrites } from '@/components/sidebar/sidebar-feed/sidebar-pending-layer'
import { isRuntimeSelectorNotFoundError } from '../listing/runtime-worktree-rpc-errors'
import { runtimeTargetForWorktreeOwner } from '../listing/worktree-owner-target'
import { runtimeTargetForWorkspaceOwner } from '@/lib/workspace/ownership/resolve-owner'
import { hasUniqueIndexedRepositoryHost } from '@/lib/workspace/ownership/repository-owner-index'
import { resolveReviewRepository } from '@/lib/source-control/review/review-owner'
import { getRepoExecutionHostId } from '../../../../../../shared/execution-host/execution-host'
import type { WorktreeSliceGet, WorktreeSliceSet } from '../listing/worktree-slice-types'
import type { WorktreeSlice } from '../worktree-slice-contract'

export function createUpdateWorktreeMeta(
  set: WorktreeSliceSet,
  get: WorktreeSliceGet
): WorktreeSlice['updateWorktreeMeta'] {
  const update: WorktreeSlice['updateWorktreeMeta'] = async (worktreeId, updates, options) => {
    const shouldApplyUpdate = options?.shouldApply
    const requestedHostId = options?.executionHostId
    const existingWorktree = findKnownWorktreeById(get(), worktreeId, requestedHostId)
    const executionHostId =
      requestedHostId ??
      existingWorktree?.hostId ??
      (get().settings?.activeRuntimeEnvironmentId ? undefined : 'local')
    if (shouldApplyUpdate && !shouldApplyUpdate(existingWorktree)) {
      return { ok: true }
    }
    const mutationUpdates =
      updates.linkedItems === undefined
        ? updates
        : {
            ...updates,
            linkedItems: updates.linkedItems,
            linkedItemsBase: updates.linkedItemsBase ?? getWorkspaceAttachments(existingWorktree),
            linkedItemsSelectionChanged:
              updates.linkedItemsSelectionChanged ?? hasExplicitWorkspaceReviewSelection(updates)
          }
    const workspaceScope = parseWorkspaceKey(worktreeId)
    if (workspaceScope?.type === 'folder') {
      return updateFolderWorkspaceMeta({
        state: get(),
        folderWorkspaceId: workspaceScope.folderWorkspaceId,
        updates: mutationUpdates,
        executionHostId
      })
    }
    let normalizedUpdates = normalizeWorkspaceAttachmentUpdate(existingWorktree, mutationUpdates)
    // Why: manual PR linking supplies only the number; resolve the head branch so Push targets the review branch.
    const linkedPrForPushTarget = isPositiveHostedReviewNumber(normalizedUpdates.linkedPR)
      ? normalizedUpdates.linkedPR
      : null
    // Why: an ambiguous owner must not throw past this update's { ok, error } contract — skip the lookup instead.
    const pushTargetOwner =
      linkedPrForPushTarget !== null &&
      normalizedUpdates.pushTarget === undefined &&
      existingWorktree &&
      !existingWorktree.pushTarget
        ? runtimeTargetForWorkspaceOwner(get(), {
            workspaceId: worktreeId,
            ...(executionHostId ? { hostId: executionHostId } : {})
          })
        : null
    const initiatingBranch = existingWorktree?.branch.replace(/^refs\/heads\//, '')
    const resolvedPushTarget =
      pushTargetOwner && existingWorktree && linkedPrForPushTarget !== null
        ? await resolveGitHubReviewPushTarget(
            pushTargetOwner,
            existingWorktree.repoId,
            linkedPrForPushTarget
          )
        : undefined
    const worktreeForUpdate = get().getKnownWorktreeById(worktreeId, executionHostId)
    if (shouldApplyUpdate && !shouldApplyUpdate(worktreeForUpdate)) {
      return { ok: true }
    }
    normalizedUpdates = normalizeGitHubPRSuppressionUpdate(
      normalizeWorkspaceAttachmentUpdate(worktreeForUpdate, mutationUpdates),
      worktreeForUpdate?.linkedPR
    )
    const currentResolvedPushTarget =
      normalizedUpdates.linkedPR === linkedPrForPushTarget &&
      worktreeForUpdate !== undefined &&
      worktreeForUpdate.branch.replace(/^refs\/heads\//, '') === initiatingBranch
        ? resolvedPushTarget
        : undefined
    const existingHostedReviewPushTargetLookup = worktreeForUpdate
      ? getHostedReviewPushTargetLookup(worktreeForUpdate)
      : null
    const nextHostedReviewPushTargetLookup = worktreeForUpdate
      ? getHostedReviewPushTargetLookup({ ...worktreeForUpdate, ...normalizedUpdates })
      : null
    // A lookup can finish after another editor changes the selected review.
    const shouldClearStaleHostedReviewPushTarget =
      Boolean(worktreeForUpdate?.pushTarget) &&
      normalizedUpdates.pushTarget === undefined &&
      currentResolvedPushTarget === undefined &&
      existingHostedReviewPushTargetLookup !== null &&
      existingHostedReviewPushTargetLookup.key !== nextHostedReviewPushTargetLookup?.key
    const shouldRefreshHostedReview = Boolean(
      worktreeForUpdate && hasChangedHostedReviewLinkUpdates(normalizedUpdates, worktreeForUpdate)
    )
    const reviewRepo =
      shouldRefreshHostedReview && worktreeForUpdate
        ? (resolveReviewRepository(get().repos, worktreeForUpdate) ?? undefined)
        : undefined
    const reviewBranch = worktreeForUpdate?.branch.replace(/^refs\/heads\//, '')

    // Why: bump lastActivityAt on comment edits so the time-decay sort doesn't drop a just-touched worktree.
    const displayNameProvenance =
      'displayName' in normalizedUpdates
        ? { displayNameIsPinned: displayNameUpdatePinsLabel(normalizedUpdates.displayName) }
        : {}
    const stampedPushTarget =
      currentResolvedPushTarget && reviewBranch
        ? { ...currentResolvedPushTarget, localBranchName: reviewBranch }
        : currentResolvedPushTarget
    const targetEnriched = stampedPushTarget
      ? { ...normalizedUpdates, ...displayNameProvenance, pushTarget: stampedPushTarget }
      : shouldClearStaleHostedReviewPushTarget
        ? { ...normalizedUpdates, ...displayNameProvenance, pushTarget: undefined }
        : normalizedUpdates.pushTarget &&
            !normalizedUpdates.pushTarget.localBranchName &&
            reviewBranch
          ? {
              ...normalizedUpdates,
              ...displayNameProvenance,
              pushTarget: { ...normalizedUpdates.pushTarget, localBranchName: reviewBranch }
            }
          : { ...normalizedUpdates, ...displayNameProvenance }
    const renameCleared =
      'displayName' in targetEnriched
        ? {
            ...targetEnriched,
            pendingFirstAgentMessageRename: false,
            firstAgentMessageRenameError: null
          }
        : targetEnriched
    // Switch point: a comment edit is not a Recent event once the host owns the stamps.
    const enriched =
      'comment' in renameCleared && !ORCA_SIDEBAR_INPUTS_IS_MAIN
        ? { ...renameCleared, lastActivityAt: Date.now() }
        : renameCleared
    // A name is the workspace's, not one host's copy of it: every host that publishes this
    // workspace is renamed; a host that refuses keeps its name and is reported.
    const renamePlan = planWorktreeRename(get(), worktreeId, enriched, executionHostId)

    // A failed save must leave the error visible even when the recovery fetch also fails.
    const deferUpdate =
      mutationUpdates.firstAgentMessageRenameError === null &&
      mutationUpdates.displayName === undefined
    let didApply = false
    const buildUpdate = (s: ReturnType<WorktreeSliceGet>) => {
      if (
        shouldApplyUpdate &&
        !shouldApplyUpdate(findKnownWorktreeById(s, worktreeId, executionHostId))
      ) {
        return s
      }
      didApply = true
      // Why the plan first: a rename covers every same-id row, and only with the name itself — the
      // rest of a mixed update belongs to the host the user edited.
      const base = renamePlan ? { ...s, ...renamePlan.applyOptimistic(s) } : s
      return buildWorktreeMetaStateUpdate(base, {
        worktreeId,
        updates: enriched,
        executionHostId,
        reviewRepo,
        reviewBranch
      })
    }
    if (!deferUpdate) {
      set(buildUpdate)
    }
    if (!deferUpdate && shouldApplyUpdate && !didApply) {
      return { ok: true }
    }
    if (hasHostedReviewLinkUpdates(enriched)) {
      bumpHostedReviewLinkMutationGeneration(worktreeId, worktreeForUpdate)
    }

    const writePrimary = (): Promise<void> =>
      persistWorktreeMeta(
        renamePlan?.primary?.target ??
          runtimeTargetForWorktreeOwner(get(), worktreeId, executionHostId),
        worktreeId,
        getWorkspaceReviewPersistenceUpdates(mutationUpdates, enriched),
        renamePlan?.primary?.hostId ?? executionHostId ?? existingWorktree?.hostId,
        worktreeForUpdate?.identity?.key
      )
    // Why with the rename plan: every host's write is started together, so a caller's own host that
    // refuses cannot leave the rest of the fleet unrenamed.
    const rename = renamePlan
      ? await settleWorktreeRename({ state: get(), worktreeId, plan: renamePlan, writePrimary })
      : null
    try {
      if (rename?.primaryError) {
        throw rename.primaryError.reason
      }
      // Why only outside a rename: the settlement already started and awaited the caller's write.
      if (!rename) {
        await writePrimary()
      }
      if (deferUpdate) {
        set(buildUpdate)
      }
      // Why the guard first: an indexed host that the repo id maps to twice cannot say which
      // owner's review to refetch, so the post-update links stay as they are.
      if (
        reviewRepo &&
        hasUniqueIndexedRepositoryHost(
          get().repos,
          reviewRepo.id,
          getRepoExecutionHostId(reviewRepo)
        )
      ) {
        refreshHostedReviewAfterMetaUpdate({
          state: get(),
          options,
          reviewRepo,
          reviewBranch,
          review: { repoOwnerExecutionHostId: getRepoExecutionHostId(reviewRepo) },
          targetEnriched,
          worktreeForUpdate
        })
      }
    } catch (err) {
      if (isRuntimeSelectorNotFoundError(err)) {
        void get().fetchWorktrees(getRepoIdFromWorktreeId(worktreeId))
        return {
          ok: false,
          error: translate(
            'auto.store.slices.worktrees.c6cf133786',
            'This workspace is no longer available.'
          )
        }
      }
      console.error('Failed to update worktree meta:', err)
      void get().fetchWorktrees(getRepoIdFromWorktreeId(worktreeId))
      // Refetch reverted the optimistic write; report failure so callers do not close on an undone save.
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
    if (rename?.failure) {
      set(rename.failure.revertPatch)
      return rename.failure.result
    }
    return { ok: true }
  }
  // A conditional write may not apply, so only an unconditional one shows ahead of main.
  return (worktreeId, updates, options) =>
    options?.shouldApply
      ? update(worktreeId, updates, options)
      : withPendingSidebarRowWrites(
          () => [
            {
              worktreeId,
              updates,
              executionHostId:
                options?.executionHostId ?? findKnownWorktreeById(get(), worktreeId)?.hostId
            }
          ],
          () => update(worktreeId, updates, options)
        )
}

import { useState } from 'react'
import { getDetachedWorkspaceReviewRequest } from '@/lib/workspace/references/workspace-detached-review-request'
import { getWorkspaceAttachmentSourceContext } from '@/lib/workspace/references/workspace-attachment-source-result'
import { getWorkspaceReferenceLinearWorkspaceId } from '@/lib/workspace/references/workspace-reference-details'
import { getWorktreeGitIdentityDisplay } from '../../../../../../shared/worktree/row-display/git-identity-display'
import { useAppStoreKey, useAppStoreKeyWhen } from '@/store/use-app-store-keys'
import { findLinkedIssueRepo, linkedIssueRepoIsOffDevice } from '@/lib/linked-issue-repo'
import { selectWorkspaceReviewState } from '../../../right-sidebar/checks-panel/review-state/checks-panel-review'
import { isStaleMergedGitHubReviewForHead } from '../../../../store/slices/hosted-review/hosted-review-cache-state'
import { getGitHubPRCacheKey } from '../../../../../../shared/github/cache/github-cache-key'
import { issueCacheKey as getIssueCacheKey } from '@/store/github/cache/cache-identity'
import { getHostedReviewCacheKey } from '@/store/slices/hosted-review/hosted-review-cache-identity'
import { isFolderRepo } from '../../../../../../shared/repository/repo-kind'
import {
  areTaskSourceContextsEqual,
  getTaskSourceCacheScope
} from '../../../../../../shared/work-items/task-source-context'
import { getWorktreeGitHubIssueRepository } from '../../../../../../shared/worktree/github-issue-repository'
import { parseWorkspaceKey } from '../../../../../../shared/workspace/identity/workspace-scope'
import {
  getWorktreeCardPrDisplay,
  isCachedMergedBranchPRCurrentForWorktree
} from '@/lib/workspace/references/worktree-card-pr-display'
import {
  getCardReviewReferenceRequest,
  pickCurrentCardReview
} from '../review/worktree-card-current-review'
import type { WorktreeCardProps } from '../controller/worktree-card-model'
import type { useWorktreeCardFoundation } from '../controller/use-worktree-card-foundation'
import { useTranslate } from '@/i18n/use-translate'

type Foundation = ReturnType<typeof useWorktreeCardFoundation>

export function useWorktreeCardReviewDetails({
  worktree,
  repo,
  hasProjectGroups,
  cardProps,
  newCardStyle
}: Pick<WorktreeCardProps, 'worktree' | 'repo'> &
  Pick<Foundation, 'hasProjectGroups' | 'cardProps' | 'newCardStyle'>) {
  const t = useTranslate()
  const gitIdentityDisplay = getWorktreeGitIdentityDisplay(worktree)
  const detachedHeadDisplay = gitIdentityDisplay?.kind === 'detached' ? gitIdentityDisplay : null
  const branch = gitIdentityDisplay?.kind === 'branch' ? gitIdentityDisplay.branchName : ''
  const folderWorkspaceId = worktree.id.startsWith('folder:')
    ? parseWorkspaceKey(worktree.id)?.type === 'folder'
      ? worktree.id.slice('folder:'.length)
      : null
    : null
  const isFolder = repo ? isFolderRepo(repo) : folderWorkspaceId !== null
  const hasPathIdentityEnabled = cardProps.includes('branch')
  const branchIdentityDisplay = !isFolder && branch.length > 0 ? branch : undefined
  // Why: without project groups a folder path is opt-in (Card display › Folder path), so hovers and
  // cards that never showed it keep hiding it until someone turns that row on.
  const folderPathIdentityDisplay =
    isFolder && (hasProjectGroups || hasPathIdentityEnabled) && worktree.path.trim().length > 0
      ? worktree.path
      : undefined
  const identityDisplay = branchIdentityDisplay ?? folderPathIdentityDisplay
  const showIdentityInNewCard = newCardStyle && hasPathIdentityEnabled && Boolean(identityDisplay)
  const folderMetaRowContent = newCardStyle
    ? hasPathIdentityEnabled && Boolean(folderPathIdentityDisplay)
    : isFolder
  const hostedReviewExactKey = getDetachedWorkspaceReviewRequest(worktree, repo)?.key
  // Why the link's repo rather than the workspace's: a workspace created from a task on
  // another host lives in that project's repo, while the issue stays where the task was
  // listed — the same disagreement that left the Issue pane unreadable. The pane, this key
  // and the refresh sweeps all resolve it through one helper so the card cannot show a state
  // the pane contradicts. `repo` stays the workspace row: the PR/checks surfaces below are
  // about this workspace's own git repo, not about its issue.
  const issueRepo = useAppStoreKey('repos', (repos) =>
    worktree.linkedIssue ? findLinkedIssueRepo(repos, worktree, worktree.linkedIssue) : null
  )
  // Why: with no row there is no cache key, so the entry stays `undefined` — which the
  // presentation reads as "still loading". The link cannot load here, so it must settle.
  const issueRepoIsOffDevice = useAppStoreKey('repos', (repos) =>
    worktree.linkedIssue ? linkedIssueRepoIsOffDevice(repos, worktree, worktree.linkedIssue) : false
  )
  const hostedReviewCacheKey =
    hostedReviewExactKey ??
    (repo && branch
      ? getHostedReviewCacheKey(
          repo.path,
          branch,
          null,
          repo.id,
          repo.connectionId,
          repo.executionHostId,
          true
        )
      : '')
  const prCacheKey =
    repo && branch
      ? getGitHubPRCacheKey(
          repo.path,
          repo.id,
          branch,
          null,
          repo.connectionId,
          repo.executionHostId,
          true
        )
      : ''
  const issueCacheKey =
    issueRepo && worktree.linkedIssue
      ? getIssueCacheKey(
          issueRepo.path,
          issueRepo.id,
          worktree.linkedIssue,
          null,
          issueRepo.connectionId,
          issueRepo.executionHostId,
          true,
          getWorktreeGitHubIssueRepository(worktree)
        )
      : ''
  // Saved workspace bindings keep equal Linear identifiers separate.
  const nextLinearSourceContext = worktree.linkedLinearIssue
    ? getWorkspaceAttachmentSourceContext('linear', repo, worktree)
    : null
  // Preserve equal source-context identity so metadata writes do not retrigger Linear fetches.
  const [linearSourceContext, setLinearSourceContext] = useState(nextLinearSourceContext)
  if (!areTaskSourceContextsEqual(linearSourceContext, nextLinearSourceContext)) {
    setLinearSourceContext(nextLinearSourceContext)
  }
  const linearWorkspaceId = getWorkspaceReferenceLinearWorkspaceId(
    worktree.linkedLinearIssueWorkspaceId,
    linearSourceContext
  )
  const linearCachePrefix = linearSourceContext
    ? getTaskSourceCacheScope(linearSourceContext)
    : null
  const linearIssueCacheKey = worktree.linkedLinearIssue
    ? linearCachePrefix
      ? `${linearCachePrefix}::${linearWorkspaceId}::${worktree.linkedLinearIssue}`
      : `${linearWorkspaceId}::${worktree.linkedLinearIssue}`
    : ''

  // Subscribe to ONLY the specific cache key when linked, avoiding subscriptions on unlinked cards.
  const hostedReviewEntry = useAppStoreKeyWhen(
    Boolean(hostedReviewCacheKey),
    'hostedReviewCache',
    (cache) => cache[hostedReviewCacheKey],
    undefined
  )
  const prCacheEntry = useAppStoreKeyWhen(
    Boolean(prCacheKey),
    'prCache',
    (cache) => cache?.[prCacheKey],
    undefined
  )
  const issueEntry = useAppStoreKeyWhen(
    Boolean(issueCacheKey),
    'issueCache',
    (cache) => cache[issueCacheKey],
    undefined
  )
  const linearIssueEntry = useAppStoreKeyWhen(
    Boolean(linearIssueCacheKey),
    'linearIssueCache',
    (cache) => cache[linearIssueCacheKey],
    undefined
  )
  const linkedLinearIssue = worktree.linkedLinearIssue
  const linearIssueFallbackEntry = useAppStoreKeyWhen(
    !linearSourceContext && Boolean(linkedLinearIssue),
    'linearIssueCache',
    (cache) => (linkedLinearIssue ? cache[linkedLinearIssue] : undefined),
    undefined
  )

  const linkedGitHubPR = worktree.linkedPR ?? null
  const linkedGitLabMR = worktree.linkedGitLabMR ?? null
  const linkedBitbucketPR = worktree.linkedBitbucketPR ?? null
  const linkedAzureDevOpsPR = worktree.linkedAzureDevOpsPR ?? null
  const linkedGiteaPR = worktree.linkedGiteaPR ?? null
  const hasNonGitHubLinkedReview =
    linkedGitLabMR !== null ||
    linkedBitbucketPR !== null ||
    linkedAzureDevOpsPR !== null ||
    linkedGiteaPR !== null
  const hasLinkedReview =
    linkedGitHubPR !== null ||
    linkedGitLabMR !== null ||
    linkedBitbucketPR !== null ||
    linkedAzureDevOpsPR !== null ||
    linkedGiteaPR !== null
  // Why: a newer hosted-review miss trusts the merged-PR cache only when the stored head proves it still describes the current commit.
  const cachedBranchPR = prCacheEntry?.data
  const cachedMergedBranchPRMatchesCurrentHead = isCachedMergedBranchPRCurrentForWorktree(
    cachedBranchPR,
    worktree
  )
  const cachedBranchFallbackGitHubPRNumber =
    linkedGitHubPR === null &&
    !hasNonGitHubLinkedReview &&
    cachedBranchPR?.number !== undefined &&
    (cachedBranchPR.state !== 'merged' || cachedMergedBranchPRMatchesCurrentHead)
      ? cachedBranchPR.number
      : null
  // Why: the Checks pane resolves GitHub and GitLab reviews through this shared selector, so a stale
  // hosted-review copy can no longer outrank the PR cache and leave the card describing a state the
  // pane denies. Bitbucket/Azure/Gitea reviews have no Checks-pane counterpart, so the card keeps
  // showing them itself.
  const hostedReviewData = isStaleMergedGitHubReviewForHead(hostedReviewEntry, worktree.head)
    ? null
    : (hostedReviewEntry?.data ?? null)
  const sharedReviewState = selectWorkspaceReviewState({
    prEntry: prCacheEntry,
    hostedEntry: hostedReviewEntry,
    currentHeadOid: worktree.head,
    linkedPR: linkedGitHubPR,
    suppressedGitHubPR: worktree.suppressedGitHubPR ?? null,
    linkedGitLabMR,
    linkedBitbucketPR,
    linkedAzureDevOpsPR,
    linkedGiteaPR
  })
  const reviewState =
    hostedReviewData !== null &&
    hostedReviewData.provider !== 'github' &&
    hostedReviewData.provider !== 'gitlab'
      ? hostedReviewData
      : sharedReviewState
  // Provenance still decides whether a discovered review may name this workspace; the selector
  // supplies its state. A PR-cache answer is this branch's own lookup, so it needs no hint key.
  const reviewStateIsBranchGitHubPR =
    reviewState !== null &&
    reviewState.provider === 'github' &&
    cachedBranchPR !== null &&
    cachedBranchPR !== undefined &&
    reviewState.number === cachedBranchPR.number
  const branchLookupGitHubPRNumber = reviewStateIsBranchGitHubPR
    ? reviewState.number
    : hostedReviewEntry?.branchLookupGitHubPRNumber
  const branchPrDisplay = getWorktreeCardPrDisplay(
    reviewState,
    linkedGitHubPR,
    linkedGitLabMR,
    linkedBitbucketPR,
    linkedAzureDevOpsPR,
    linkedGiteaPR,
    {
      reviewHintKey:
        reviewStateIsBranchGitHubPR && !hasLinkedReview
          ? ''
          : hostedReviewEntry?.linkedReviewHintKey,
      branchLookupGitHubPRNumber,
      suppressedGitHubPR: worktree.suppressedGitHubPR ?? null
    },
    t
  )
  const linkedReviewRequest = getCardReviewReferenceRequest(worktree, repo, branchPrDisplay)
  const linkedReviewKey = linkedReviewRequest?.key ?? ''
  const linkedReviewEntry = useAppStoreKeyWhen(
    Boolean(linkedReviewKey),
    'hostedReviewCache',
    (cache) => cache[linkedReviewKey],
    undefined
  )
  const prDisplayFetchedAt = reviewStateIsBranchGitHubPR
    ? prCacheEntry?.fetchedAt
    : hostedReviewEntry?.fetchedAt
  const prDisplay = pickCurrentCardReview(
    branchPrDisplay,
    prDisplayFetchedAt,
    linkedReviewRequest,
    linkedReviewEntry
  )

  return {
    detachedHeadDisplay,
    branch,
    folderWorkspaceId,
    isFolder,
    branchIdentityDisplay,
    folderPathIdentityDisplay,
    identityDisplay,
    showIdentityInNewCard,
    folderMetaRowContent,
    hostedReviewCacheKey,
    issueRepo,
    issueRepoIsOffDevice,
    issueCacheKey,
    issueEntry,
    linearIssueEntry,
    linearIssueFallbackEntry,
    linearSourceContext,
    linearWorkspaceId,
    linkedGitHubPR,
    linkedGitLabMR,
    linkedBitbucketPR,
    linkedAzureDevOpsPR,
    linkedGiteaPR,
    cachedBranchFallbackGitHubPRNumber,
    prDisplay
  }
}

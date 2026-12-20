import { getRepoExecutionHostId } from '../../../../../../shared/execution-host/execution-host'
import { useChecksDetailTimer } from './use-checks-detail-timer'
import {
  ChecksDetailPollingPolicy,
  nextChecksPollBackoffMs
} from '../../../../../../shared/github/checks/checks-detail-polling-policy'
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  gitLabPipelineJobsToPRChecks,
  gitLabPipelineToPRCheck
} from '../../../../../../shared/source-control/checks/gitlab/gitlab-pipeline-checks'
import {
  checksPanelAsyncResultKey,
  checksPanelHostedReviewAsyncResultKey
} from './checks-panel-async-result-key'
import type { ChecksPanelContextState } from '../review-state/use-checks-panel-context-state'
import type { ChecksPanelControllerState } from '../panel/use-checks-panel-controller-state'
import type { ChecksPanelComposerState } from '../review-actions/use-checks-panel-composer-state'
import {
  fetchGitLabMRDetailsForChecks,
  gitLabMRCommentsToPRComments
} from '../review-data/gitlab-review-client'
import { checksPanelLoadErrorMessage } from '../review-data/checks-panel-forge-owner'
import { forgeOwnerHostIdForWorkspace } from '@/runtime/source-control/forge/forge-credential-target'
import type { PRCheckDetail } from '../../../../../../shared/github/checks/check-types'
import { isWslDistroNotRunningRefusal } from '../../../../../../shared/remote-runtime/wsl-hosts/wsl-distro-not-running-refusal'
import { translate } from '@/i18n/i18n'
import type { GitLabProjectRef } from '../../../../../../shared/gitlab/gitlab-types'

function hasUnfinishedChecks(checks: readonly PRCheckDetail[]): boolean {
  return checks.some((check) => check.status !== 'completed')
}

export type ChecksPanelPollingInput = Pick<
  ChecksPanelContextState,
  | 'activeGitLabReview'
  | 'hostedReviewCacheKey'
  | 'pr'
  | 'prCacheKey'
  | 'prNumber'
  | 'showsPickedReview'
> &
  Pick<
    ChecksPanelControllerState,
    | 'asyncResultKeyRef'
    | 'activeWorktree'
    | 'branch'
    | 'fetchPRChecks'
    | 'isPanelVisible'
    | 'pollIntervalRef'
    | 'prevChecksRef'
    | 'repo'
    | 'retractStalePRRefreshError'
    | 'setChecks'
    | 'setChecksError'
    | 'setChecksLoading'
    | 'setComments'
    | 'setCommentsError'
    | 'setCommentsLoading'
    | 'gitLabProjectRefRef'
  > &
  Pick<ChecksPanelComposerState, 'isCurrentAsyncResult'> & {
    /** The rows already on screen; a timer-only model (the read-owner tests) omits them. */
    checks?: ChecksPanelControllerState['checks']
  }

export function useChecksPanelPolling(model: ChecksPanelPollingInput) {
  const modelRef = useRef(model)
  const [policy] = useState(() => new ChecksDetailPollingPolicy())
  const policyRef = useRef(policy)
  useEffect(() => {
    modelRef.current = model
  })
  const { activeGitLabReview, pr, prNumber, prCacheKey, branch, repo, hostedReviewCacheKey } = model
  const requestIdentity = JSON.stringify([
    repo?.id,
    repo?.path,
    repo?.executionHostId,
    repo?.connectionId,
    model.activeWorktree?.hostId,
    branch,
    activeGitLabReview ? 'gitlab' : 'github',
    activeGitLabReview?.number ?? prNumber,
    activeGitLabReview?.headSha ?? pr?.headSha,
    activeGitLabReview?.gitlabProject?.host,
    activeGitLabReview?.gitlabProject?.path,
    pr?.prRepo?.owner,
    pr?.prRepo?.repo,
    pr?.prRepo?.host,
    activeGitLabReview ? hostedReviewCacheKey : prCacheKey
  ])
  const gitLabDetailsLoadingGenerationRef = useRef(0)
  const fetchChecks = useCallback(
    async ({
      force = false,
      background = false,
      prNumberOverride,
      wakeWslDistro = false
    }: {
      force?: boolean
      prNumberOverride?: number | null
      /** Refresh or a check action: a user act that may start a stopped WSL distro. */
      wakeWslDistro?: boolean
      /** The panel's own timer: a paired host may answer from its last read at its cadence. */
      background?: boolean
    } = {}) => {
      const {
        repo,
        prNumber,
        branch,
        pr,
        prCacheKey,
        checks,
        fetchPRChecks,
        isCurrentAsyncResult,
        setChecksLoading,
        setChecks,
        setChecksError,
        pollIntervalRef,
        prevChecksRef,
        retractStalePRRefreshError,
        showsPickedReview
      } = modelRef.current
      const readStartedAt = Date.now()
      const checksPending = hasUnfinishedChecks(checks ?? [])
      const targetPRNumber = prNumberOverride ?? prNumber
      if (!repo || !targetPRNumber) {
        return
      }
      // Why: a scheduled poll refreshes rows already on screen; flipping loading state blanks counts and disables buttons on every tick.
      if (!background) {
        setChecksLoading(true)
      }
      try {
        const requestKey = checksPanelAsyncResultKey(
          prCacheKey,
          branch,
          targetPRNumber,
          pr?.prRepo,
          pr?.headSha
        )
        const result = await fetchPRChecks(
          repo.path,
          targetPRNumber,
          showsPickedReview ? undefined : branch,
          pr?.headSha,
          pr?.prRepo,
          {
            // Why: a run can change state without a headSha bump; skip the renderer/gh cache so the panel shows live progress.
            force: force || checksPending,
            throwOnError: true,
            repoId: repo.id,
            repoOwnerExecutionHostId: getRepoExecutionHostId(repo),
            ...(wakeWslDistro ? { wakeWslDistro: true } : {}),
            ...(background ? { background: true } : {})
          }
        )
        if (!isCurrentAsyncResult(requestKey)) {
          return
        }
        setChecks(result)
        if (!showsPickedReview) {
          retractStalePRRefreshError(prCacheKey, readStartedAt)
        }

        // Unchanged details back off; a changed result restores the selected cadence.
        const signature = policyRef.current.accept(result)
        pollIntervalRef.current = nextChecksPollBackoffMs(
          pollIntervalRef.current,
          signature === prevChecksRef.current ? 'unchanged' : 'changed'
        )
        prevChecksRef.current = signature
      } catch (err) {
        if (
          !isCurrentAsyncResult(
            checksPanelAsyncResultKey(prCacheKey, branch, targetPRNumber, pr?.prRepo, pr?.headSha)
          )
        ) {
          return
        }
        // A stopped WSL distro is refused, not failed: the shown checks stay, Refresh starts it.
        if (!isWslDistroNotRunningRefusal(err)) {
          console.warn('Failed to fetch PR checks:', err)
        }
        setChecksError(checksPanelLoadErrorMessage(err, getRepoExecutionHostId(repo)))
        policyRef.current.fail()
        pollIntervalRef.current = nextChecksPollBackoffMs(pollIntervalRef.current, 'failed')
      } finally {
        if (
          !background &&
          isCurrentAsyncResult(
            checksPanelAsyncResultKey(prCacheKey, branch, targetPRNumber, pr?.prRepo, pr?.headSha)
          )
        ) {
          setChecksLoading(false)
        }
      }
    },
    []
  )

  const fetchGitLabDetails = useCallback(
    async ({
      mrNumberOverride,
      headShaOverride,
      projectRefOverride,
      commitAsCurrent = false,
      isRequestCurrent,
      background = false,
      suppressLoading = background
    }: {
      mrNumberOverride?: number | null
      headShaOverride?: string | null
      projectRefOverride?: GitLabProjectRef
      commitAsCurrent?: boolean
      isRequestCurrent?: () => boolean
      /** A poll or tab entry: refused rather than booting a stopped WSL distro. */
      background?: boolean
      /** Rows are already on screen, so a refresh must not flash the loading state. */
      suppressLoading?: boolean
    } = {}) => {
      const {
        activeGitLabReview,
        repo,
        branch,
        hostedReviewCacheKey,
        asyncResultKeyRef,
        activeWorktree,
        isCurrentAsyncResult,
        gitLabProjectRefRef,
        setChecks,
        setChecksError,
        setChecksLoading,
        setComments,
        setCommentsError,
        setCommentsLoading,
        pollIntervalRef,
        prevChecksRef
      } = modelRef.current
      const targetMRNumber = mrNumberOverride ?? activeGitLabReview?.number ?? null
      // Why: the project must belong to the same review as the iid; a missing one stays out of the payload.
      const targetProjectRef =
        mrNumberOverride == null ? activeGitLabReview?.gitlabProject : projectRefOverride
      const targetHeadSha =
        headShaOverride === undefined ? (activeGitLabReview?.headSha ?? null) : headShaOverride
      if (!repo || !targetMRNumber) {
        return
      }
      const requestKey = checksPanelHostedReviewAsyncResultKey(
        hostedReviewCacheKey,
        branch,
        'gitlab',
        targetMRNumber,
        targetProjectRef,
        targetHeadSha
      )
      // Without commitAsCurrent the caller only reads for the selected review; skip a target the panel doesn't own.
      if (
        isRequestCurrent?.() === false ||
        (!commitAsCurrent && !isCurrentAsyncResult(requestKey))
      ) {
        return
      }
      if (commitAsCurrent) {
        asyncResultKeyRef.current = requestKey
      }
      // Why: a background poll must not invalidate the generation a foreground request is about to clear, or its flags stay true with nobody left to unset them.
      const loadingGeneration = suppressLoading
        ? gitLabDetailsLoadingGenerationRef.current
        : gitLabDetailsLoadingGenerationRef.current + 1
      if (!suppressLoading) {
        gitLabDetailsLoadingGenerationRef.current = loadingGeneration
        setChecksLoading(true)
        setCommentsLoading(true)
      }
      try {
        const details = await fetchGitLabMRDetailsForChecks({
          repoPath: repo.path,
          repoId: repo.id,
          iid: targetMRNumber,
          repoOwnerExecutionHostId: forgeOwnerHostIdForWorkspace(repo, activeWorktree),
          projectRef: targetProjectRef,
          background
        })
        if (isRequestCurrent?.() === false || !isCurrentAsyncResult(requestKey)) {
          return
        }
        if (details === null) {
          throw new Error('GitLab MR details are unavailable')
        }
        gitLabProjectRefRef.current = details.item.projectRef ?? null
        const result = gitLabPipelineJobsToPRChecks(details.pipelineJobs ?? [])
        const pipelineCheck = details.pipeline
          ? gitLabPipelineToPRCheck(
              details.pipeline,
              translate('auto.components.GitLabItemDialog.02cbe2de44', 'Pipeline'),
              details.headSha
            )
          : null
        setChecks(result, pipelineCheck)
        setComments(gitLabMRCommentsToPRComments(details?.comments))
        const signature = policyRef.current.accept(result, pipelineCheck)
        pollIntervalRef.current = nextChecksPollBackoffMs(
          pollIntervalRef.current,
          signature === prevChecksRef.current ? 'unchanged' : 'changed'
        )
        prevChecksRef.current = signature
      } catch (err) {
        if (isRequestCurrent?.() === false || !isCurrentAsyncResult(requestKey)) {
          return
        }
        if (!isWslDistroNotRunningRefusal(err)) {
          console.warn('Failed to fetch GitLab MR checks:', err)
        }
        // One MR details request contains both pipeline and discussion; report failure for both.
        const message = checksPanelLoadErrorMessage(err, getRepoExecutionHostId(repo))
        setChecksError(message)
        setCommentsError(message)
        policyRef.current.fail()
        pollIntervalRef.current = nextChecksPollBackoffMs(pollIntervalRef.current, 'failed')
      } finally {
        if (
          !suppressLoading &&
          gitLabDetailsLoadingGenerationRef.current === loadingGeneration &&
          isCurrentAsyncResult(requestKey)
        ) {
          setChecksLoading(false)
          setCommentsLoading(false)
        }
      }
    },
    []
  )

  useChecksDetailTimer({
    model,
    modelRef,
    policyRef,
    requestIdentity,
    fetchChecks,
    fetchGitLabDetails
  })

  return { fetchChecks, fetchGitLabDetails }
}

export type ChecksPanelPollingState = ReturnType<typeof useChecksPanelPolling>

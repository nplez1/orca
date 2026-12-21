import { loadCheckDetailsWithProviderFallback } from '@/runtime/jenkins-check-details-client'
import { callRuntimeRpc } from '@/runtime/rpc/calls/runtime-rpc-call'
import { withGitHubCheckDetailsTimeout } from '@/runtime/repository-github/github-check-details-timeout'
import { createRuntimeRpcAbortError } from '@/runtime/rpc/calls/abortable-runtime-environment-call'
import { normalizeCheckRunDetailsLogTails } from '@/lib/source-control/checks/check-run-details-log-normalization'
import {
  GITHUB_CHECK_DETAILS_TIMEOUT_MESSAGE,
  isGitHubCheckDetailsTimeout
} from '../../../../../shared/github/checks/check-details-deadline'
import {
  beginGitHubChecksTabDetails,
  settleGitHubChecksTabDetails,
  settleGitHubChecksTabDetailsKeepingShown,
  type CheckDetailsLoadState
} from '@/components/github/github-checks-tab-state'
import {
  checkDetailsRowState,
  readCachedCheckDetails,
  rememberCheckDetails
} from '@/components/github/check-details-cache'
import { getGitHubRuntimeRepoId } from '@/lib/work-items/github/github-source-runtime-context'
import type { PRCheckDetail } from '../../../../../shared/github/checks/check-types'
import { translate } from '@/i18n/i18n'
import type { ChecksTabActionContext } from './checks-tab-actions'

export function requestGitHubCheckDetails(
  ctx: ChecksTabActionContext,
  check: PRCheckDetail,
  key: string
): void {
  if (!ctx.canUseChecksRepoContext || (!check.checkRunId && !check.workflowRunId && !check.url)) {
    return
  }
  const requestId = ++ctx.nextCheckDetailsRequestIdRef.current
  const readFor = checkDetailsRowState(check)
  const commit = (next: Omit<CheckDetailsLoadState, 'requestId'>): void => {
    if (!ctx.mountedRef.current) {
      return
    }
    ctx.setChecksState((current) => settleGitHubChecksTabDetails(current, key, requestId, next))
  }
  const commitFailure = (next: Omit<CheckDetailsLoadState, 'requestId'>): void => {
    if (!ctx.mountedRef.current) {
      return
    }
    ctx.setChecksState((current) =>
      settleGitHubChecksTabDetailsKeepingShown(current, key, requestId, next)
    )
  }
  ctx.setChecksState((current) =>
    beginGitHubChecksTabDetails(current, key, requestId, readCachedCheckDetails(check))
  )
  const detailsRequest = loadCheckDetailsWithProviderFallback(check, () =>
    withGitHubCheckDetailsTimeout((signal) =>
      ctx.runtimeHost
        ? callRuntimeRpc<Awaited<ReturnType<typeof window.api.gh.prCheckDetails>>>(
            { kind: 'environment', environmentId: ctx.runtimeHost.environmentId },
            'github.prCheckDetails',
            {
              repo: getGitHubRuntimeRepoId(ctx.sourceContext, ctx.repoId ?? ctx.itemRepoId),
              checkRunId: check.checkRunId,
              workflowRunId: check.workflowRunId,
              checkName: check.name,
              url: check.url,
              prRepo: ctx.prRepo,
              // Only a click or Retry asks: the user's act may start a stopped WSL distro.
              wakeWslDistro: true
            },
            { timeoutMs: 30_000, signal }
          )
        : window.api.gh.prCheckDetails({
            repoPath: ctx.repoPath ?? '',
            repoId: ctx.repoId ?? undefined,
            sourceContext: ctx.sourceContext,
            checkRunId: check.checkRunId,
            workflowRunId: check.workflowRunId,
            checkName: check.name,
            url: check.url,
            prRepo: ctx.prRepo,
            wakeWslDistro: true
          })
    )
  )
  void detailsRequest
    .then((rawDetails) => {
      const details = normalizeCheckRunDetailsLogTails(rawDetails)
      const readAt = Date.now()
      if (details) {
        rememberCheckDetails(check, { data: details, fetchedAt: readAt, readFor })
      }
      commit({
        loading: false,
        details,
        error: details
          ? null
          : translate(
              'auto.components.GitHubItemDialog.e15a8b77ef',
              'No inline details are available for this check.'
            ),
        readAt,
        readFor
      })
    })
    .catch((err) => {
      const timeoutMessage = translate(
        'auto.runtime.githubCheckDetailsTimeout.timedOut',
        GITHUB_CHECK_DETAILS_TIMEOUT_MESSAGE
      )
      const isTimeout =
        isGitHubCheckDetailsTimeout(err) || (err instanceof Error && err.message === timeoutMessage)
      commitFailure({
        loading: false,
        details: null,
        error: isTimeout
          ? timeoutMessage
          : err instanceof Error && err.name === 'AbortError'
            ? createRuntimeRpcAbortError().message
            : translate(
                'auto.components.GitHubItemDialog.e45324fbed',
                'Failed to load check details.'
              ),
        readAt: Date.now(),
        readFor
      })
    })
}

import { getProviderChecksOutcome } from '../../../../../../shared/source-control/checks/provider-check-summary'
import type { GitHubWorkItem } from '../../../../../../shared/github/work-items/work-item-types'
import React, { useRef, useEffect, useEffectEvent } from 'react'
import { useTranslate } from '@/i18n/use-translate'
import { CheckCircle2, AlertCircle, Clock3, Minus } from 'lucide-react'
import { Tooltip, TooltipTrigger, TooltipContent } from '@/components/ui/tooltip'
import { cn } from '@/lib/class-names'
import { getChecksPillTone, getChecksLabel } from '../../task-page-checks-pill'
import {
  getHostedReviewMergeReadiness,
  type HostedReviewMergeMarker,
  type HostedReviewMergeReadinessInput
} from '@/components/hosted-review-merge-readiness'

// Why the marker's tone is not the pill's tone: the pill's colour reports CI, so painting
// "merge blocked" in it would put two meanings back into one signal. Same reason the reason
// itself is only ever named in the tooltip.
const MERGE_MARKER_CLASS: Record<Exclude<HostedReviewMergeMarker, 'none'>, string> = {
  checking: 'bg-muted-foreground/70',
  waiting: 'bg-status-warning',
  blocked: 'bg-destructive'
}

/**
 * A work item carries its CI roll-up as `checksSummary`, while the readiness helper takes the
 * `status` the card uses — so the two must be bridged explicitly. `none` means "no checks
 * configured", which is not a check status at all, so it maps to `undefined`.
 */
function checksStatusForWorkItem(item: GitHubWorkItem): HostedReviewMergeReadinessInput['status'] {
  const state = item.checksSummary?.state
  return state === undefined || state === 'none' ? undefined : state
}

const visibilityCallbacksByElement = new Map<Element, () => void>()
let sharedVisibilityObserver: IntersectionObserver | null = null

function disconnectSharedObserverIfIdle(): void {
  if (visibilityCallbacksByElement.size === 0 && sharedVisibilityObserver) {
    sharedVisibilityObserver.disconnect()
    sharedVisibilityObserver = null
  }
}

function getSharedVisibilityObserver(): IntersectionObserver | null {
  if (typeof IntersectionObserver === 'undefined') {
    return null
  }
  if (!sharedVisibilityObserver) {
    sharedVisibilityObserver = new IntersectionObserver(
      (entries) => {
        const triggered: (() => void)[] = []
        for (const entry of entries) {
          if (!entry.isIntersecting) {
            continue
          }
          const callback = visibilityCallbacksByElement.get(entry.target)
          if (!callback) {
            continue
          }
          visibilityCallbacksByElement.delete(entry.target)
          sharedVisibilityObserver?.unobserve(entry.target)
          triggered.push(callback)
        }
        disconnectSharedObserverIfIdle()
        let firstError: unknown
        let hasError = false
        for (const callback of triggered) {
          try {
            callback()
          } catch (error) {
            if (!hasError) {
              hasError = true
              firstError = error
            }
          }
        }
        if (hasError) {
          throw firstError
        }
      },
      {
        rootMargin: '160px 0px'
      }
    )
  }
  return sharedVisibilityObserver
}

/** Shares one IntersectionObserver across PR check cells and disconnects it when idle. */
function observeCheckCellVisibility(element: Element, onVisible: () => void): () => void {
  const observer = getSharedVisibilityObserver()
  if (!observer) {
    return () => {}
  }
  visibilityCallbacksByElement.set(element, onVisible)
  observer.observe(element)
  return () => {
    visibilityCallbacksByElement.delete(element)
    sharedVisibilityObserver?.unobserve(element)
    disconnectSharedObserverIfIdle()
  }
}

export function PRChecksCell({
  item,
  onOpen,
  onLoadChecks
}: {
  item: GitHubWorkItem
  onOpen: () => void
  onLoadChecks: (item: GitHubWorkItem) => void
}): React.JSX.Element {
  const t = useTranslate()
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const needsChecks = item.type === 'pr' && !item.checksSummary
  const loadChecksForVisibleCell = useEffectEvent(() => {
    onLoadChecks(item)
  })
  useEffect(() => {
    if (!needsChecks) {
      return
    }
    const node = triggerRef.current
    if (!node) {
      return
    }
    return observeCheckCellVisibility(node, loadChecksForVisibleCell)
  }, [
    item.headSha,
    item.id,
    item.prRepo?.host,
    item.prRepo?.owner,
    item.prRepo?.repo,
    item.repoId,
    needsChecks,
    onLoadChecks
  ])
  if (item.type !== 'pr') {
    return (
      <span className="text-[11px] text-muted-foreground">
        {t('auto.components.TaskPage.b1eaa18ace', 'Issue')}
      </span>
    )
  }
  const requestLoadChecks = (): void => {
    onLoadChecks(item)
  }
  const outcome = getProviderChecksOutcome(item.checksSummary)
  const Icon =
    outcome === 'success'
      ? CheckCircle2
      : outcome === 'failure'
        ? AlertCircle
        : outcome === 'pending'
          ? Clock3
          : Minus
  // Why: a green "Passing" pill reads as "this can merge", but checks are one requirement
  // a provider imposes. The blocker is named in the tooltip, and the row's Merge column
  // still owns the action. Nothing is claimed when the provider has not reported.
  const mergeReadiness = getHostedReviewMergeReadiness({
    ...item,
    status: checksStatusForWorkItem(item)
  })
  const mergeMarker = mergeReadiness.marker
  const tooltipLabel =
    mergeMarker === 'none'
      ? t('auto.components.TaskPage.995dd6af9b', 'Open PR checks')
      : `${t('auto.components.TaskPage.995dd6af9b', 'Open PR checks')} · ${mergeReadiness.reason}`
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          ref={triggerRef}
          type="button"
          onFocus={requestLoadChecks}
          onMouseEnter={requestLoadChecks}
          onClick={(event) => {
            event.stopPropagation()
            requestLoadChecks()
            onOpen()
          }}
          className={cn(
            'inline-flex max-w-full items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-medium transition hover:brightness-110',
            getChecksPillTone(item)
          )}
        >
          <Icon className="size-3" />
          <span className="truncate">{getChecksLabel(item, t)}</span>
          {mergeMarker === 'none' ? null : (
            <span
              aria-hidden="true"
              data-pr-merge-blocked-marker={mergeMarker}
              className={cn('size-1.5 shrink-0 rounded-full', MERGE_MARKER_CLASS[mergeMarker])}
            />
          )}
        </button>
      </TooltipTrigger>
      <TooltipContent side="bottom" sideOffset={6}>
        {tooltipLabel}
      </TooltipContent>
    </Tooltip>
  )
}

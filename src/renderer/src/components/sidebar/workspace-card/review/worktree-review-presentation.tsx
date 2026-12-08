import { getProviderChecksOutcome } from '../../../../../../shared/source-control/checks/provider-check-summary'
import { cn } from '@/lib/class-names'
import { ReviewIcon } from '@/components/github/review-status-icon'
import {
  getHostedReviewMergeReadiness,
  type HostedReviewMergeMarker
} from '@/components/hosted-review-merge-readiness'
import { translate } from '@/i18n/i18n'
import type { Translate } from '@/i18n/use-translate'
import '../activity/worktree-card-empty-inputs'
import { checksLabel } from './workspace-review-check-label'
import type { WorktreeCardPrDisplay } from './worktree-card-pr-display'

// Last-known review data; the marker lets offscreen rows drop it so reveal re-anchors its shared clock.
export const STALE_REVIEW_SHIMMER =
  'stale-review-shimmer shimmer shimmer-duration-2400 shimmer-steps-30'

export function getReviewLabel(review: WorktreeCardPrDisplay): 'MR' | 'PR' {
  return review.provider === 'gitlab' ? 'MR' : 'PR'
}

export function getReviewStatusLabel(
  review: WorktreeCardPrDisplay,
  t: Translate = translate
): string {
  const values = { review: getReviewLabel(review) }
  if (review.state === 'merged') {
    return t('workspace.reviewStatus.merged', '{{review}}: Merged', values)
  }
  if (review.state === 'closed') {
    return t('workspace.reviewStatus.closed', '{{review}}: Closed', values)
  }
  if (review.state === 'draft') {
    return t('workspace.reviewStatus.draft', '{{review}}: Draft', values)
  }
  const outcome = review.status
    ? getProviderChecksOutcome(review.checksSummary, review.status)
    : undefined
  if (outcome === 'cancelled') {
    return `${getReviewLabel(review)}: ${checksLabel(outcome, t)}`
  }
  if (outcome === 'failure') {
    return t('workspace.reviewStatus.checksFailed', '{{review}} checks: Failed', values)
  }
  if (outcome === 'pending') {
    return t('workspace.reviewStatus.checksPending', '{{review}} checks: Pending', values)
  }
  if (outcome === 'success') {
    return t('workspace.reviewStatus.checksPassing', '{{review}} checks: Passing', values)
  }
  return t('workspace.reviewStatus.open', '{{review}}: Open', values)
}

export function getProviderName(review: WorktreeCardPrDisplay): string {
  if (review.provider === 'gitlab') {
    return 'GitLab'
  }
  if (review.provider === 'bitbucket') {
    return 'Bitbucket'
  }
  if (review.provider === 'azure-devops') {
    return 'Azure DevOps'
  }
  if (review.provider === 'gitea') {
    return 'Gitea'
  }
  return 'GitHub'
}

/** The marker's tone names which kind of not-yet, not how bad it is. */
const MERGE_MARKER_TONE: Record<Exclude<HostedReviewMergeMarker, 'none'>, string> = {
  checking: 'bg-muted-foreground/70',
  waiting: 'bg-status-warning',
  blocked: 'bg-destructive'
}

/**
 * The glyph's colour already answers "how did CI go", so mergeability rides alongside it as a
 * corner dot rather than recolouring the glyph — otherwise a PR with green checks and a pending
 * approval would turn amber and read as failing CI.
 *
 * A dot therefore means "the provider named something that stops this merge" — amber for a
 * requirement still outstanding, rose for a hard blocker — or, muted, "the provider has not
 * decided yet". Its absence means the provider positively reported an open merge box, so a
 * dotless green glyph never asserts a mergeability nobody confirmed.
 *
 * The dot is not raised for checks-only blockers: the glyph colour already carries those, and a
 * marker that fires for CI would mean nothing more than the colour it sits on.
 *
 * Why the dot ring: it cuts the marker out of the glyph's strokes so a 5px dot stays legible at
 * 13px. Why no legend: the reason travels in the tooltip and the screen-reader label
 * (`getReviewStatusLabel`), so the marker never has to carry a meaning on colour alone.
 */
export function ReviewIconWithMergeMarker({
  review,
  className,
  variant = 'generic'
}: {
  review: WorktreeCardPrDisplay
  className?: string
  variant?: 'provider' | 'generic'
}): React.JSX.Element {
  const { marker } = getHostedReviewMergeReadiness(review)

  if (marker === 'none') {
    return <ReviewIcon review={review} className={className} variant={variant} />
  }

  return (
    <span className="relative inline-flex">
      <ReviewIcon review={review} className={className} variant={variant} />
      <span
        aria-hidden="true"
        data-review-merge-marker={marker}
        className={cn(
          'absolute -right-px -bottom-px size-[5px] rounded-full ring-2 ring-sidebar',
          MERGE_MARKER_TONE[marker]
        )}
      />
    </span>
  )
}

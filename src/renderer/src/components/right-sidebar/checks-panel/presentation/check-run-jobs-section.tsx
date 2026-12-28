import { checkJobIdentities } from '@/lib/editor/view-state/check-details-reading-cache'
import {
  getCheckStatusLabel,
  isGitLabAllowedFailureJob
} from '@/components/github/pr-check-presentation'
import { useTranslate } from '@/i18n/use-translate'
import type { PRCheckDetail, PRCheckJob } from '../../../../../../shared/github/checks/check-types'
import { paneCheckSteps } from '../../../../../../shared/check-step-visibility'
import { CheckStepOutcomeIcon } from '@/components/check-step-outcome-icon'
import { resolveStepOutcome } from '../../../../../../shared/source-control/checks/pr-check-step-status'
import { CheckJobLogTail } from '../logs/check-job-log-tail'

/** fork-comment-ok: b09 moved the fork's CheckJobSteps (stage list included) beside the jobs section.
 * One job's steps or CI stages.
 *
 * GitHub Actions keeps its compact failures-only list here; a stage list (Jenkins) is reduced to
 * the stages still moving and the ones that failed, capped, because a pipeline can list hundreds.
 */
function CheckJobSteps({ job }: { job: PRCheckJob }): React.JSX.Element | null {
  const t = useTranslate()
  const { steps, hiddenCount } = paneCheckSteps(job)
  if (steps.length === 0 && hiddenCount === 0) {
    return null
  }
  return (
    <div className="mt-1 grid gap-0.5 pl-2">
      {steps.map((step) => (
        <div
          // fork-comment-ok: a Jenkins stage list can repeat a stage name in a loop, and duplicate
          // React keys would make it drop or duplicate rows.
          key={step.id ?? `${step.name}:${step.startedAt ?? ''}`}
          className="flex min-w-0 items-center gap-1.5 text-[11px] text-muted-foreground"
        >
          <CheckStepOutcomeIcon outcome={resolveStepOutcome(step)} />
          <span className="min-w-0 flex-1 truncate">{step.name}</span>
          <span className="shrink-0">{step.conclusion ?? step.status}</span>
        </div>
      ))}
      {hiddenCount > 0 && (
        <div className="text-[11px] text-muted-foreground">
          {t('checkDetails.hiddenStages', '+{{value0}} more stages', {
            value0: hiddenCount
          })}
        </div>
      )}
    </div>
  )
}

/** Lists only the failed jobs when any failed, otherwise every job. */
export function CheckRunJobsSection({
  check,
  jobs
}: {
  check: PRCheckDetail
  jobs: readonly PRCheckJob[]
}): React.JSX.Element {
  const t = useTranslate()
  const entries = checkJobIdentities(jobs)
  const failedEntries = entries.filter(({ job }) => resolveStepOutcome(job) === 'failure')
  const shownEntries = failedEntries.length > 0 ? failedEntries : entries
  return (
    <div className="min-w-0 border-t border-border/60 pt-2">
      <div className="mb-1.5 text-3xs font-semibold uppercase tracking-wide text-muted-foreground">
        {failedEntries.length > 0
          ? t('auto.components.right.sidebar.checks.panel.content.066fedd446', 'Failed jobs')
          : t('auto.components.right.sidebar.checks.panel.content.49731703ea', 'Jobs')}
      </div>
      <div className="flex flex-col gap-2">
        {shownEntries.map(({ job, identity }) => (
          <div key={identity} className="min-w-0">
            <div className="flex min-w-0 items-center gap-2">
              <span className="min-w-0 flex-1 truncate text-xs font-medium text-foreground">
                {job.name}
              </span>
              <span className="shrink-0 text-2xs text-muted-foreground">
                {isGitLabAllowedFailureJob(check, job)
                  ? getCheckStatusLabel(check, t)
                  : (job.conclusion ??
                    job.status ??
                    t('auto.components.right.sidebar.checks.panel.content.ee07b33924', 'unknown'))}
              </span>
            </div>
            <CheckJobSteps job={job} />
            <CheckJobLogTail job={job} surface="sidebar" jobIdentity={identity} />
          </div>
        ))}
      </div>
      {jobs.length >= 100 && (
        <div className="mt-1.5 text-3xs text-muted-foreground">
          {t(
            'auto.components.right.sidebar.checks.panel.content.a2fb3f4408',
            'Showing first 100 jobs'
          )}
        </div>
      )}
    </div>
  )
}

import { LoaderCircle } from 'lucide-react'
import {
  getCheckStatusLabel,
  formatCheckTimestamp
} from '@/components/github/pr-check-presentation'
import { formatBuildDuration } from '@/components/check-build-metadata'
import { JenkinsRebuildButton } from '@/components/jenkins-rebuild-button'
import { useIntlLocale, useTranslate } from '@/i18n/use-translate'
import type { PRCheckDetail } from '../../../../../../shared/github/checks/check-types'

export function CheckRunMetadata({
  check,
  startedAt: startedAtIso,
  completedAt: completedAtIso,
  durationMs,
  refreshing = false
}: {
  check: PRCheckDetail
  startedAt: string | null | undefined
  completedAt: string | null | undefined
  durationMs?: number | null
  refreshing?: boolean
}): React.JSX.Element {
  const t = useTranslate()
  const intlLocale = useIntlLocale()
  const startedAt = formatCheckTimestamp(startedAtIso, intlLocale)
  const completedAt = formatCheckTimestamp(completedAtIso, intlLocale)
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 text-2xs text-muted-foreground">
      <span>
        {t('auto.components.right.sidebar.checks.panel.content.a54ae21c6f', 'Status:')}{' '}
        {getCheckStatusLabel(check, t)}
      </span>
      {startedAt && (
        <span>
          {t('auto.components.right.sidebar.checks.panel.content.fd46a70f1a', 'Started')}{' '}
          {startedAt}
        </span>
      )}
      {completedAt && (
        <span>
          {t('auto.components.right.sidebar.checks.panel.content.00e1c1658a', 'Completed')}{' '}
          {completedAt}
        </span>
      )}
      {durationMs !== null && durationMs !== undefined && (
        <span>
          {t('checkDetails.duration', 'Duration')} {formatBuildDuration(durationMs)}
        </span>
      )}
      {check.checkRunId && (
        <span className="font-mono">
          {t('auto.components.right.sidebar.checks.panel.content.aa8494ae3c', 'check #')}
          {check.checkRunId}
        </span>
      )}
      {check.workflowRunId && (
        <span className="font-mono">
          {t('auto.components.right.sidebar.checks.panel.content.2dd5ddabc4', 'workflow #')}
          {check.workflowRunId}
        </span>
      )}
      {refreshing && (
        <span role="status" aria-live="polite" className="flex items-center gap-1">
          <LoaderCircle className="size-3 animate-spin" />
          {t('githubChecks.refreshingDetails', 'Refreshing check details…')}
        </span>
      )}
      {/* Why no onStarted: this panel polls, so the row picks the new build up on its own. */}
      <JenkinsRebuildButton check={check} className="ml-auto" />
    </div>
  )
}

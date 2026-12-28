import { Clipboard, ExternalLink, GitBranch } from 'lucide-react'
import { toast } from 'sonner'
import { translate } from '@/i18n/i18n'
import type { Translate } from '@/i18n/use-translate'
import type { JiraIssue } from '../../../../../../shared/jira/jira-types'
import {
  applyJiraIssueKeyCasing,
  removeIntraWordApostrophes
} from '../../../../../../shared/workspace/naming/workspace-name'
import type { WorkspaceSeedNameOptions } from '../../../../../../shared/workspace/naming/workspace-name'
import { foldLatinAccents } from '../../../../../../shared/text/latin-accent-folding'
import { getJiraIssueKeyCasingSeedOptions } from '@/lib/work-items/jira/jira-issue-key-casing'
import { buildJiraIssuePrompt } from '../creation/jira-prompt-templates'
import {
  issueCopiedMessage,
  issueCopyFailedMessage,
  type IssueCopyTarget
} from '../../../clipboard/issue-copy-target-messages'
import type { JiraIssueWorkspaceAction } from './jira-issue-workspace-content'
import { openAppHttpLink } from '@/lib/browser/navigation/app-http-link-open'

export function buildJiraBranchName(
  issue: Pick<JiraIssue, 'key' | 'title'>,
  options: WorkspaceSeedNameOptions = {}
): string {
  const slug = removeIntraWordApostrophes(foldLatinAccents(issue.title))
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 52)
    .replace(/-+$/, '')
  return applyJiraIssueKeyCasing(
    `${issue.key.toLowerCase()}${slug ? `-${slug}` : ''}`,
    issue.key,
    options.jiraIssueKeyCasing
  )
}

export async function copyJiraTextToClipboard(
  text: string,
  target: IssueCopyTarget
): Promise<boolean> {
  try {
    await window.api.ui.writeClipboardText(text)
    toast.success(issueCopiedMessage(target))
    return true
  } catch {
    toast.error(issueCopyFailedMessage(target))
    return false
  }
}

export function getJiraIssueWorkspaceActions(
  issue: JiraIssue,
  t: Translate = translate
): JiraIssueWorkspaceAction[] {
  return [
    {
      key: 'open-in-jira',
      label: t('auto.components.JiraIssueWorkspace.69da9a208c', 'Open in Jira'),
      icon: ExternalLink,
      url: issue.url,
      action: () => openAppHttpLink(issue.url)
    },
    {
      key: 'copy-url',
      label: t('auto.components.JiraIssueWorkspace.779bb91ee0', 'Copy URL'),
      icon: Clipboard,
      action: () => void copyJiraTextToClipboard(issue.url, 'url')
    },
    {
      key: 'copy-key',
      label: t('auto.components.JiraIssueWorkspace.38839801e8', 'Copy key'),
      icon: Clipboard,
      action: () => void copyJiraTextToClipboard(issue.key, 'key')
    },
    {
      key: 'copy-branch-name',
      label: t('auto.components.JiraIssueWorkspace.80efa101c5', 'Copy suggested branch name'),
      icon: GitBranch,
      action: () =>
        void copyJiraTextToClipboard(
          buildJiraBranchName(issue, getJiraIssueKeyCasingSeedOptions()),
          'branchName'
        )
    },
    {
      key: 'copy-prompt',
      label: t('auto.components.JiraIssueWorkspace.0cc62bd690', 'Copy prompt'),
      icon: Clipboard,
      action: () => void copyJiraTextToClipboard(buildJiraIssuePrompt(issue), 'prompt')
    }
  ]
}

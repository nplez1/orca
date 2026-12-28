import type { TaskPageGroups } from './task-page/task-page-groups'

/** The flat slice the fork's Jira board surfaces read, derived from the page's groups. */
export type TaskPageJiraBoardModel = {
  accountBackedTaskSourceHostId: TaskPageGroups['sourceHosts']['accountBackedTaskSourceHostId']
  jiraTaskSourceContext: TaskPageGroups['sourceHosts']['jiraTaskSourceContext']
  jiraStatus: TaskPageGroups['providerStatus']['jiraStatus']
  jiraIssueAttachmentIndex: TaskPageGroups['composerActions']['jiraIssueAttachmentIndex']
  selectedJiraIssue: TaskPageGroups['jiraDetail']['selectedJiraIssue']
  openJiraDetailPage: TaskPageGroups['jiraDetail']['openJiraDetailPage']
  handleOpenOrUseJiraItem: TaskPageGroups['composerActions']['handleOpenOrUseJiraItem']
  handleUseJiraItem: TaskPageGroups['composerActions']['handleUseJiraItem']
  getJiraIssueWorkspaces: TaskPageGroups['jiraListing']['getJiraIssueWorkspaces']
}

import type { JiraIssueSummaryGenerationResult } from '../../jira/jira-issue-summary-generation'
import type {
  JiraBoard,
  JiraBoardIssuePage,
  JiraBoardOverview,
  JiraComment,
  JiraConnectionStatus,
  JiraCreateField,
  JiraCreateIssueResult,
  JiraEditableField,
  JiraIssue,
  JiraIssueSearchPage,
  JiraIssueType,
  JiraMutationResult,
  JiraPriority,
  JiraProject,
  JiraProjectStatusOrder,
  JiraSprintAssignment,
  JiraTransition,
  JiraUser,
  JiraViewer
} from '../../jira/jira-types'

export type JiraConnectResult = { ok: true; viewer: JiraViewer } | { ok: false; error: string }
export type JiraCommentResult = { ok: true; id: string } | { ok: false; error: string }

export type JiraRpcResults = {
  'jira.addIssueComment': JiraCommentResult
  'jira.cancelGenerateIssueSummary': { ok: true }
  'jira.connect': JiraConnectResult
  'jira.createIssue': JiraCreateIssueResult
  'jira.disconnect': { ok: true }
  'jira.generateIssueSummary': JiraIssueSummaryGenerationResult
  'jira.getBoardOverview': JiraBoardOverview
  'jira.getIssue': JiraIssue | null
  'jira.getIssueSprintAssignment': JiraSprintAssignment
  'jira.getProjectStatusOrder': JiraProjectStatusOrder
  'jira.issueComments': JiraComment[]
  'jira.listAssignableUsers': JiraUser[]
  'jira.listBoardIssues': JiraBoardIssuePage
  'jira.listBoards': JiraBoard[]
  'jira.listCreateFields': JiraCreateField[]
  'jira.listEditFields': JiraEditableField[]
  'jira.listIssueTypes': JiraIssueType[]
  'jira.listIssues': JiraIssue[]
  'jira.listIssuesPage': JiraIssueSearchPage
  'jira.listPriorities': JiraPriority[]
  'jira.listProjects': JiraProject[]
  'jira.listTransitions': JiraTransition[]
  'jira.lookupIssueSummary': JiraIssue | null
  'jira.readStatus': JiraConnectionStatus
  'jira.searchIssues': JiraIssue[]
  'jira.searchIssuesPage': JiraIssueSearchPage
  'jira.searchUsers': JiraUser[]
  'jira.selectSite': JiraConnectionStatus
  'jira.status': JiraConnectionStatus
  'jira.testConnection': JiraConnectResult
  'jira.updateIssue': JiraMutationResult
}

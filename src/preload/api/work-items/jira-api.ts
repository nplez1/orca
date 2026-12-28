import type { JiraMediaFormat } from '../../../shared/jira/jira-attachment-image'
import type { JiraFavouriteFilterList } from '../../../shared/jira/jira-favourite-filters'
import type {
  JiraIssueSummaryGenerationRequest,
  JiraIssueSummaryGenerationCancellation,
  JiraIssueSummaryGenerationResult
} from '../../../shared/jira/jira-issue-summary-generation'
import type {
  JiraBoard,
  JiraBoardIssuePage,
  JiraBoardIssuePageRequest,
  JiraBoardOverview,
  JiraComment,
  JiraCommentBodyFormat,
  JiraConnectionStatus,
  JiraCreateField,
  JiraCreateIssueArgs,
  JiraEditableField,
  JiraIssue,
  JiraIssueFilter,
  JiraIssueListFilters,
  JiraIssueSearchPage,
  JiraIssueType,
  JiraIssueUpdate,
  JiraMutationResult,
  JiraPriority,
  JiraProject,
  JiraProjectStatusOrder,
  JiraSiteSelection,
  JiraSprintAssignment,
  JiraTransition,
  JiraUser,
  JiraViewer
} from '../../../shared/jira/jira-types'

export type JiraApi = {
  connect: (args: {
    siteUrl: string
    email: string
    apiToken: string
    authType?: 'cloud' | 'server'
  }) => Promise<{ ok: true; viewer: JiraViewer } | { ok: false; error: string }>
  disconnect: (args?: { siteId?: string }) => Promise<void>
  selectSite: (args: { siteId: JiraSiteSelection }) => Promise<JiraConnectionStatus>
  status: () => Promise<JiraConnectionStatus>
  readStatus: () => Promise<JiraConnectionStatus>
  testConnection: (args?: {
    siteId?: string
  }) => Promise<{ ok: true; viewer: JiraViewer } | { ok: false; error: string }>
  searchIssues: (args: {
    jql: string
    limit?: number
    siteId?: JiraSiteSelection
    requestId?: string
  }) => Promise<JiraIssue[]>
  cancelSearchIssues: (args: { requestId: string }) => Promise<void>
  searchIssuesPage: (args: {
    jql: string
    limit?: number
    siteId?: JiraSiteSelection
    pageToken?: string
    startAt?: number
    requestId?: string
  }) => Promise<JiraIssueSearchPage>
  listIssues: (args?: {
    filter?: JiraIssueFilter
    limit?: number
    siteId?: JiraSiteSelection
    filters?: JiraIssueListFilters
  }) => Promise<JiraIssue[]>
  listIssuesPage: (args?: {
    filter?: JiraIssueFilter
    limit?: number
    siteId?: JiraSiteSelection
    filters?: JiraIssueListFilters
    pageToken?: string
    startAt?: number
  }) => Promise<JiraIssueSearchPage>
  getIssue: (args: {
    key: string
    siteId?: string
    mediaFormat?: JiraMediaFormat
  }) => Promise<JiraIssue | null>
  lookupIssueSummary: (args: {
    key: string
    siteId: string
    requestId?: string
  }) => Promise<JiraIssue | null>
  cancelIssueSummary: (args: { requestId: string }) => Promise<void>
  createIssue: (
    args: JiraCreateIssueArgs
  ) => Promise<{ ok: true; id: string; key: string; url: string } | { ok: false; error: string }>
  generateIssueSummary: (
    args: JiraIssueSummaryGenerationRequest
  ) => Promise<JiraIssueSummaryGenerationResult>
  cancelGenerateIssueSummary: (args: JiraIssueSummaryGenerationCancellation) => Promise<void>
  updateIssue: (args: {
    key: string
    updates: JiraIssueUpdate
    siteId?: string
  }) => Promise<JiraMutationResult>
  addIssueComment: (args: {
    key: string
    body: string
    siteId?: string
    bodyFormat?: JiraCommentBodyFormat
  }) => Promise<{ ok: true; id: string } | { ok: false; error: string }>
  issueComments: (args: {
    key: string
    siteId?: string
    strict?: boolean
    mediaFormat?: JiraMediaFormat
  }) => Promise<JiraComment[]>
  listProjects: (args?: { siteId?: JiraSiteSelection }) => Promise<JiraProject[]>
  listFavouriteFilters: (args: { siteId: string }) => Promise<JiraFavouriteFilterList>
  listIssueTypes: (args: { projectIdOrKey: string; siteId?: string }) => Promise<JiraIssueType[]>
  listCreateFields: (args: {
    projectIdOrKey: string
    issueTypeId: string
    siteId?: string
  }) => Promise<JiraCreateField[]>
  listEditFields: (args: {
    key: string
    siteId?: string
    strict?: boolean
  }) => Promise<JiraEditableField[]>
  listPriorities: (args?: { siteId?: string; strict?: boolean }) => Promise<JiraPriority[]>
  listAssignableUsers: (args: {
    key: string
    query?: string
    siteId?: string
    strict?: boolean
  }) => Promise<JiraUser[]>
  listAssignableUsersForProject: (args: {
    projectIdOrKey: string
    query?: string
    siteId?: string
  }) => Promise<JiraUser[]>
  searchUsers: (args?: { query?: string; siteId?: string }) => Promise<JiraUser[]>
  listTransitions: (args: {
    key: string
    siteId?: string
    strict?: boolean
  }) => Promise<JiraTransition[]>
  getProjectStatusOrder: (args: {
    projectKey: string
    siteId?: string
  }) => Promise<JiraProjectStatusOrder>
  listBoards: (args?: { siteId?: JiraSiteSelection; name?: string }) => Promise<JiraBoard[]>
  getBoardOverview: (args: { boardId: string; siteId: string }) => Promise<JiraBoardOverview>
  listBoardIssues: (args: JiraBoardIssuePageRequest) => Promise<JiraBoardIssuePage>
  getIssueSprintAssignment: (args: {
    key: string
    siteId?: string
    boardId?: string
  }) => Promise<JiraSprintAssignment>
}

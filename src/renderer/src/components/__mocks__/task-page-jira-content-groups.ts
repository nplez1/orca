import type { TaskPageJiraContent } from '../task-page/jira/Content'

type JiraContentGroups = Parameters<typeof TaskPageJiraContent>[0]['groups']

/** Wraps the flat Jira content fixture fields into the page's group shape. */
export function jiraContentGroups(flat: Record<string, unknown>): JiraContentGroups {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: tests supply only the members the Jira content reads.
  return {
    providerStatus: {
      jiraStatus: flat.jiraStatus,
      jiraStatusReady: flat.jiraStatusReady,
      jiraConnected: flat.jiraConnected
    },
    accountScope: { selectedJiraSiteId: flat.selectedJiraSiteId },
    listOptions: { hideTaskSource: flat.hideTaskSource },
    sourceState: { taskSource: flat.taskSource },
    sourceHosts: {
      jiraTaskSourceContext: flat.jiraTaskSourceContext ?? null,
      jiraTaskSourceScopeKey: flat.jiraTaskSourceScopeKey,
      accountBackedTaskSourceHostId: flat.accountBackedTaskSourceHostId
    },
    jiraDetail: {
      selectedJiraIssue: flat.selectedJiraIssue ?? null,
      openJiraDetailPage: flat.openJiraDetailPage,
      jiraDetailSourceContext: flat.jiraDetailSourceContext ?? null,
      setSelectedJiraIssueKey: flat.setSelectedJiraIssueKey,
      setSelectedJiraIssueFallback: flat.setSelectedJiraIssueFallback
    },
    detailPage: { closeTaskDetailPage: flat.closeTaskDetailPage },
    jiraSearch: {
      jiraHasWorkspace: flat.jiraHasWorkspace,
      setJiraHasWorkspace: flat.setJiraHasWorkspace,
      jiraSearchInput: flat.jiraSearchInput,
      setJiraSearchInput: flat.setJiraSearchInput,
      appliedJiraSearch: flat.appliedJiraSearch,
      setAppliedJiraSearch: flat.setAppliedJiraSearch,
      activeJiraPreset: flat.activeJiraPreset,
      setActiveJiraPreset: flat.setActiveJiraPreset,
      jiraCurrentSprint: flat.jiraCurrentSprint,
      setJiraCurrentSprint: flat.setJiraCurrentSprint
    },
    jiraView: {
      jiraOrderBy: flat.jiraOrderBy,
      jiraOrderDirection: flat.jiraOrderDirection,
      handleJiraSort: flat.handleJiraSort,
      jiraColumnIds: flat.jiraColumnIds,
      jiraColumns: flat.jiraColumns,
      toggleJiraColumn: flat.toggleJiraColumn,
      jiraViewMode: flat.jiraViewMode,
      setJiraViewMode: flat.setJiraViewMode,
      jiraBoardViewMode: flat.jiraBoardViewMode,
      setJiraBoardViewMode: flat.setJiraBoardViewMode,
      jiraSelectedBoard: flat.jiraSelectedBoard ?? null,
      setJiraProjectStatusOrder: flat.setJiraProjectStatusOrder
    },
    jiraLoad: {
      jiraIssues: flat.jiraIssues,
      setJiraIssues: flat.setJiraIssues,
      jiraLoading: flat.jiraLoading,
      setJiraLoading: flat.setJiraLoading,
      jiraError: flat.jiraError,
      setJiraError: flat.setJiraError,
      jiraErrorDetailsOpen: flat.jiraErrorDetailsOpen,
      setJiraErrorDetailsOpen: flat.setJiraErrorDetailsOpen,
      jiraJqlRejection: flat.jiraJqlRejection,
      setJiraJqlRejection: flat.setJiraJqlRejection,
      jiraRefreshNonce: flat.jiraRefreshNonce,
      setJiraRefreshNonce: flat.setJiraRefreshNonce,
      jiraListPage: flat.jiraListPage ?? null,
      setJiraListPage: flat.setJiraListPage,
      jiraListLoadingMore: flat.jiraListLoadingMore,
      setJiraListLoadingMore: flat.setJiraListLoadingMore,
      jiraListLoadMoreError: flat.jiraListLoadMoreError,
      setJiraListLoadMoreError: flat.setJiraListLoadMoreError,
      jiraListGenerationRef: flat.jiraListGenerationRef,
      loadMoreJiraListPage: flat.loadMoreJiraListPage
    },
    jiraListing: {
      getJiraIssueWorkspaces: flat.getJiraIssueWorkspaces,
      displayedJiraIssues: flat.displayedJiraIssues,
      displayedJiraStatusOrder: flat.displayedJiraStatusOrder,
      displayedJiraProjectScope: flat.displayedJiraProjectScope,
      sortedJiraIssues: flat.sortedJiraIssues,
      linkedJiraIssueRefs: flat.linkedJiraIssueRefs ?? [],
      linkedJiraIssueRefsSignature: flat.linkedJiraIssueRefsSignature ?? '[]'
    },
    connectDialogs: { setJiraConnectOpen: flat.setJiraConnectOpen },
    composerActions: {
      handleUseJiraItem: flat.handleUseJiraItem,
      handleOpenOrUseJiraItem: flat.handleOpenOrUseJiraItem,
      jiraIssueAttachmentIndex: flat.jiraIssueAttachmentIndex
    },
    resumeState: { jiraSearchPersistReadyRef: flat.jiraSearchPersistReadyRef },
    jiraSavedFilterState: flat.jiraSavedFilterState,
    jiraFavouriteState: flat.jiraFavouriteState,
    jiraQuickFilterState: flat.jiraQuickFilterState,
    jiraProjectList: flat.jiraProjectList,
    jiraProjectPick: flat.jiraProjectPick
  } as unknown as JiraContentGroups
}

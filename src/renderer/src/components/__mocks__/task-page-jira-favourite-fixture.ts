import { useMemo, useRef } from 'react'
import { vi, type Mock } from 'vitest'
import { useAppStore } from '@/store'
import type { ExecutionHostId } from '../../../../shared/execution-host/execution-host'
import type { JiraIssue, JiraIssueSearchPage } from '../../../../shared/jira/jira-types'
import type { JiraSavedFilterState } from '../../../../shared/jira/jira-saved-filters'
import { useTaskPageJiraListState } from '../task-page/jira/use-task-page-jira-list-state'
import { useTaskPageJiraListEffects } from '../task-page/jira/listing/use-task-page-jira-list-effects'

const favouriteTransport: {
  catalogue: Mock
  readSaved: Mock
  mutateSaved: Mock
  readQuick: Mock
  list: Mock
  search: Mock
  loadMore: Mock
  resume: Mock
} = vi.hoisted(() => ({
  catalogue: vi.fn(),
  readSaved: vi.fn(),
  mutateSaved: vi.fn(),
  readQuick: vi.fn(),
  list: vi.fn(),
  search: vi.fn(),
  loadMore: vi.fn(),
  resume: vi.fn()
}))
export { favouriteTransport }
vi.mock('@/runtime/jira/runtime-jira-favourite-filters-client', () => ({
  jiraListFavouriteFiltersForTarget: favouriteTransport.catalogue
}))
vi.mock('@/runtime/jira/runtime-jira-saved-filter-state', () => ({
  readJiraSavedFilterState: favouriteTransport.readSaved,
  mutateJiraSavedFilters: favouriteTransport.mutateSaved
}))
vi.mock('@/runtime/jira/runtime-jira-quick-filter-state', () => ({
  readJiraQuickFilterState: favouriteTransport.readQuick
}))
vi.mock('@/runtime/jira/runtime-jira-detail-client', () => ({
  jiraListPrioritiesForTarget: vi.fn()
}))
vi.mock('@/runtime/jira/runtime-jira-client', () => ({
  jiraGetProjectStatusOrder: vi.fn()
}))

export const favourite = {
  id: 'fav-1',
  name: 'My Jira favourite',
  jql: 'filter = 12345 ORDER BY updated DESC',
  siteId: 'site-a'
}
export const named = { id: 'named', name: 'Custom named filter', jql: 'project = CUSTOM' }
export const emptySaved: JiraSavedFilterState = { filters: [named], activeFilterId: null }
const emptyIssues: JiraIssue[] = []
const emptyPage: JiraIssueSearchPage = {
  issues: emptyIssues,
  hasMore: false,
  total: null,
  continuation: null
}
/** What the list's page read reports beyond the rows; a test sets it to pin truncation. */
export const favouritePageMeta: { hasMore: boolean; total: number | null } = {
  hasMore: false,
  total: null
}
const noop = () => {}
/** The list reads a page; the fixture's transports answer with rows, so wrap them. */
const asPage = (issues: JiraIssue[]): JiraIssueSearchPage => ({
  ...emptyPage,
  ...favouritePageMeta,
  issues
})

export function resetFavouriteTransport() {
  vi.resetAllMocks()
  favouritePageMeta.hasMore = false
  favouritePageMeta.total = null
  favouriteTransport.catalogue.mockImplementation(async (_target, siteId: string) => ({
    supported: true,
    filters: [{ ...favourite, siteId }],
    truncated: false
  }))
  favouriteTransport.readSaved.mockResolvedValue(emptySaved)
  favouriteTransport.mutateSaved.mockImplementation(async (_target, mutation) => ({
    ...emptySaved,
    activeFilterId: mutation.kind === 'select' ? mutation.id : null
  }))
  favouriteTransport.readQuick.mockResolvedValue({ statuses: [] })
  favouriteTransport.list.mockResolvedValue(emptyIssues)
  favouriteTransport.search.mockResolvedValue(emptyIssues)
  favouriteTransport.loadMore.mockResolvedValue(emptyPage)
  // The hooks now read these actions from the store, so point them at the fixture's transports.
  useAppStore.setState({
    setTaskResumeState: favouriteTransport.resume,
    listJiraIssues: favouriteTransport.list,
    searchJiraIssues: favouriteTransport.search,
    listJiraIssuePage: async (...args: unknown[]) => asPage(await favouriteTransport.list(...args)),
    searchJiraIssuePage: async (...args: unknown[]) =>
      asPage(await favouriteTransport.search(...args)),
    loadMoreJiraIssues: favouriteTransport.loadMore
  })
}

export type FavouriteFixtureProps = { hostId?: ExecutionHostId; siteId?: string; enabled?: boolean }
export function useFavouriteTaskPage({
  hostId = 'runtime:owner-a',
  siteId = 'site-a',
  enabled = true
}: FavouriteFixtureProps = {}) {
  const sourceContext = useMemo(
    () => ({
      kind: 'task-source' as const,
      provider: 'jira' as const,
      projectId: 'folder-project',
      hostId,
      providerIdentity: { provider: 'jira' as const, siteId: siteId === 'all' ? null : siteId }
    }),
    [hostId, siteId]
  )
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: The actual Jira hooks only read the supplied fields from the preceding provider pipeline.
  const sourceGroups = {
    taskPage: { settings: { activeRuntimeEnvironmentId: 'different-focused-server' } },
    providerStatus: {
      jiraStatus: {
        connected: true,
        sites: [],
        activeSiteId: siteId,
        viewer: null,
        credentialError: null
      },
      jiraStatusReady: true,
      jiraConnected: true
    },
    accountScope: { selectedJiraSiteId: siteId },
    sourceState: { taskSource: enabled ? 'jira' : 'github' },
    sourceHosts: {
      jiraTaskSourceContext: sourceContext,
      accountBackedTaskSourceHostId: hostId,
      jiraTaskSourceScopeKey: JSON.stringify([hostId, siteId])
    },
    resumeState: { taskResumeApplied: true }
  } as unknown as Parameters<typeof useTaskPageJiraListState>[0]
  const state = useTaskPageJiraListState(sourceGroups)
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: All fields read by the actual Jira list effect are supplied; unrelated provider stages are omitted.
  const effectsGroups = {
    ...sourceGroups,
    ...state,
    resumeState: { jiraSearchPersistReadyRef: useRef(true), taskResumeApplied: true },
    jiraDetail: { selectedJiraIssueKey: null, setSelectedJiraIssue: noop },
    jiraProjectList: { availableJiraProjects: [], jiraProjectsLoading: false },
    jiraProjectPick: { jiraProjectFilter: null },
    jiraListing: { linkedJiraIssueRefs: [], linkedJiraIssueRefsSignature: '[]' }
  } as unknown as Parameters<typeof useTaskPageJiraListEffects>[0]
  useTaskPageJiraListEffects(effectsGroups)
  return state
}

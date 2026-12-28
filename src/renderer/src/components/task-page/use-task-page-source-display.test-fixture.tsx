import { cleanup } from '@testing-library/react'
import { useLayoutEffect } from 'react'
import { taskPageGitHubResumeCache } from '@/store/github/sources/task-page-github-resume-cache'
import { afterEach, beforeEach, vi, type Mock } from 'vitest'
import type { AppState } from '@/store/types'
import { TooltipProvider } from '@/components/ui/tooltip'
import { useAppStore } from '@/store'
import { i18n } from '@/i18n/i18n'
import type { WorkItemsCacheSources } from '@/store/github/cache/cache-model'
import type { GitHubRepositoryIdentity as GitHubOwnerRepo } from '../../../../shared/github/repositories/repository-identity'
import type { Repo } from '../../../../shared/repository/repo-types'
import { useTaskPageStoreBindings } from './use-task-page-store-bindings'
import { useTaskPageRepoSelection } from './use-task-page-repo-selection'
import { useTaskPageRuntimeHosts } from './use-task-page-runtime-hosts'
import { useTaskPageSourceAvailability } from './use-task-page-source-availability'
import { useTaskPageSourceSummary } from './use-task-page-source-summary'
import { useTaskPageProviderState } from './use-task-page-provider-state'
import { useTaskPageGitHubListState } from './github/listing/use-task-page-github-list-state'
import { useTaskPageGitHubDetail } from './github/use-task-page-github-detail'
import { useTaskPageGitHubCacheReconciliation } from './github/cache/use-task-page-github-cache-reconciliation'
import { useTaskPageGitHubIssueDraft } from './github/issue-creation/use-task-page-github-issue-draft'
import { useTaskPageGitHubMutationState } from './github/mutations/use-task-page-github-mutation-state'
import { useTaskPageGitHubListActivity } from './github/listing/use-task-page-github-list-activity'
import { useTaskPageSourceDisplay } from './use-task-page-source-display'
import { TaskPageGitHubListChrome } from './github/listing/Filters'
import { TaskPageGitHubList } from './github/listing/List'
import { useTaskPageWorkspaceActions } from './use-task-page-workspace-actions'

export const Q1 = 'is:issue is:open'
export const Q2 = 'is:issue label:bug'
export const upstream = { owner: 'upstream-owner', repo: 'project' }
export const fork = { owner: 'fork-owner', repo: 'project', host: 'ghe.example.com' }
export const sources = (issues: GitHubOwnerRepo | null, prs = issues): WorkItemsCacheSources => ({
  issues,
  prs,
  originCandidate: fork,
  upstreamCandidate: upstream
})
// Saved project identity is the upstream; the list's resolved source can differ.
export const repo: Repo = {
  id: 'repo',
  path: '/repo',
  displayName: 'Project',
  badgeColor: '#000',
  addedAt: 1,
  executionHostId: 'local',
  upstream
}
export const sshTwin: Repo = {
  ...repo,
  path: '/ssh/repo',
  connectionId: 'box',
  executionHostId: 'ssh:box'
}

const initialStore = useAppStore.getState()
const initialApiDescriptor = Object.getOwnPropertyDescriptor(window, 'api')
// listWorkItems answers by repo path and query; a missing answer fails the fetch.
export const listAnswers = new Map<string, WorkItemsCacheSources>()
export const setIssueSourcePreference: Mock<AppState['setIssueSourcePreference']> =
  vi.fn<AppState['setIssueSourcePreference']>()

function useMountedSourceDisplay(runRequests = false) {
  const store = useTaskPageStoreBindings()
  const selection = useTaskPageRepoSelection({
    taskPage: store.taskPage,
    repoCatalog: store.repoCatalog,
    providerStatus: store.providerStatus
  })
  const hosts = useTaskPageRuntimeHosts({
    taskPage: store.taskPage,
    repoCatalog: store.repoCatalog,
    repoScope: selection.repoScope,
    listOptions: selection.listOptions
  })
  const sourceHosts = useTaskPageSourceAvailability({
    ...store,
    ...selection,
    ...hosts
  })
  const availabilityNotices = useTaskPageSourceSummary({
    ...store,
    ...selection,
    ...hosts,
    sourceHosts
  })
  const provider = useTaskPageProviderState({
    ...store,
    ...selection,
    ...hosts
  })
  const source = {
    ...store,
    ...selection,
    ...hosts,
    sourceHosts,
    availabilityNotices,
    ...provider
  }
  const list = useTaskPageGitHubListState(source)
  const detail = useTaskPageGitHubDetail({ ...source, ...list })
  const githubSources = useTaskPageGitHubCacheReconciliation({ ...source, ...list, ...detail })
  const newGitHubIssue = useTaskPageGitHubIssueDraft(source)
  const githubMutations = useTaskPageGitHubMutationState({
    ...source,
    ...list,
    githubSources
  })
  const activityInput = {
    ...source,
    ...list,
    ...detail,
    githubSources,
    newGitHubIssue,
    githubMutations,
    resumeState: {
      ...provider.resumeState,
      taskResumeApplied: runRequests && provider.resumeState.taskResumeApplied
    }
  }
  const { githubListing, githubPaging, githubSearchActions } =
    useTaskPageGitHubListActivity(activityInput)
  const workspaceActions = useTaskPageWorkspaceActions(activityInput)
  const sourceDisplay = useTaskPageSourceDisplay(activityInput)
  return {
    ...activityInput,
    githubListing,
    githubPaging,
    githubSearchActions,
    workspaceActions,
    sourceDisplay
  }
}
type MountedSourceDisplay = ReturnType<typeof useMountedSourceDisplay>
export let view: MountedSourceDisplay
// A child, so the list's own subscriptions never count as Harness renders.
function MountedList({ model }: { model: MountedSourceDisplay }) {
  return <TaskPageGitHubList groups={model} />
}
/** Harness renders since the last reset; a test resets it to count one update's renders. */
export const harnessRenders = { count: 0 }
export function Harness({
  runRequests = false,
  list = false
}: {
  runRequests?: boolean
  list?: boolean
}) {
  harnessRenders.count += 1
  const model = useMountedSourceDisplay(runRequests)
  // Tests read the committed model between acts.
  useLayoutEffect(() => {
    view = model
  })
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the mounted pipeline plus inert non-GitHub group stubs covers every field Filters reads; no effect handler is fired here.
  const filtersModel = {
    ...model,
    githubActivity: { githubTasksBusy: false },
    jiraDetail: { setSelectedJiraIssueKey: vi.fn(), setSelectedJiraIssueFallback: vi.fn() },
    jiraLoad: { setJiraIssues: vi.fn(), setJiraLoading: vi.fn(), setJiraError: vi.fn() },
    jiraView: { jiraBoardViewMode: 'board', jiraSelectedBoard: null },
    linearTeamPicker: {
      defaultLinearTeamSelection: null,
      linearTeamSelection: [],
      linearTeamOptions: []
    },
    linearPresentation: { selectedLinearTeamForExternalLink: null },
    connectDialogs: { setLinearConnectOpen: vi.fn() },
    composerActions: {
      handleLinearWorkspaceChange: vi.fn(),
      handleLinearTeamSelectionChange: vi.fn(),
      handleLinearScopeOpen: vi.fn()
    }
  } as unknown as Parameters<typeof TaskPageGitHubListChrome>[0]['groups']
  return (
    <TooltipProvider>
      <TaskPageGitHubListChrome groups={filtersModel} />
      <output data-testid="mounted-rows">
        {model.githubPages.pages[model.githubPages.currentPage]
          ?.map((row) => row.title)
          .join(',') ?? ''}
      </output>
      <output data-testid="mounted-count">
        {model.githubPages.countedTotalPages ?? 'unknown'}
      </output>
      {list ? <MountedList model={model} /> : null}
    </TooltipProvider>
  )
}

/** Each mounted source-display test starts from a clean store, preload API and resume cache. */
export function installSourceDisplayTestLifecycle() {
  beforeEach(() => {
    taskPageGitHubResumeCache.clear()
    listAnswers.clear()
    setIssueSourcePreference.mockReset()
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        gh: {
          countWorkItems: vi.fn().mockResolvedValue(0),
          viewer: vi.fn().mockResolvedValue(null),
          listWorkItems: vi.fn(async ({ repoPath, query = '' }) => {
            const answer = listAnswers.get(`${repoPath}\0${query}`)
            if (!answer) {
              throw new Error('list failed')
            }
            return { items: [], sources: answer }
          })
        },
        repos: { update: vi.fn(async ({ repoId }) => ({ ...repo, id: repoId })) },
        ui: { set: vi.fn().mockResolvedValue(undefined) }
      }
    })
    useAppStore.setState({ ...initialStore, workItemsCache: {} }, true)
  })
  afterEach(async () => {
    await i18n.changeLanguage('en')
    cleanup()
    useAppStore.setState(initialStore, true)
    if (initialApiDescriptor) {
      Object.defineProperty(window, 'api', initialApiDescriptor)
    } else {
      Reflect.deleteProperty(window, 'api')
    }
  })
}

// @vitest-environment happy-dom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { JiraProject } from '../../../../shared/jira/jira-types'
import { toRuntimeExecutionHostId } from '../../../../shared/execution-host/execution-host'
import { useAppStore } from '@/store'
import { useTaskPageProviderMetadata } from './use-task-page-provider-metadata'

const transport = vi.hoisted(() => ({ jiraListProjects: vi.fn() }))
const linear = vi.hoisted(() => ({ cached: vi.fn(), list: vi.fn() }))
vi.mock('@/runtime/jira/runtime-jira-client', () => ({
  jiraListProjects: transport.jiraListProjects
}))

const PROJECT: JiraProject = { id: '1', key: 'APP', name: 'App', siteId: 'site-1' }
const OTHER_PROJECT: JiraProject = { id: '2', key: 'OPS', name: 'Ops', siteId: 'site-1' }
const jiraContext = {
  kind: 'task-source',
  provider: 'jira',
  projectId: 'project',
  hostId: toRuntimeExecutionHostId('account-owner')
} as const

// Why: the effect deps must keep their identity across renders, or the hook re-reads forever.
function fixture(
  overrides: Record<string, unknown> = {}
): Parameters<typeof useTaskPageProviderMetadata>[0] {
  const flat = {
    linearConnected: true,
    jiraConnected: true,
    selectedLinearWorkspaceId: 'workspace-1',
    selectedJiraSiteId: 'site-1',
    taskSource: 'jira',
    linearTaskSourceContext: null,
    jiraTaskSourceContext: jiraContext,
    jiraTaskSourceScopeKey: 'jira-scope',
    taskResumeApplied: true,
    ...overrides
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: This isolated hook reads only the listed pipeline fields.
  return {
    providerStatus: {
      providerRuntimeContextKey: 'provider-scope',
      linearConnected: flat.linearConnected,
      jiraConnected: flat.jiraConnected
    },
    accountScope: {
      selectedLinearWorkspaceId: flat.selectedLinearWorkspaceId,
      selectedJiraSiteId: flat.selectedJiraSiteId
    },
    sourceState: { taskSource: flat.taskSource },
    sourceHosts: {
      linearTaskSourceContext: flat.linearTaskSourceContext,
      jiraTaskSourceContext: flat.jiraTaskSourceContext,
      jiraTaskSourceScopeKey: flat.jiraTaskSourceScopeKey
    },
    resumeState: { taskResumeApplied: flat.taskResumeApplied }
  } as unknown as Parameters<typeof useTaskPageProviderMetadata>[0]
}

beforeEach(() => {
  transport.jiraListProjects.mockReset()
  linear.cached.mockReset().mockReturnValue(null)
  linear.list.mockReset().mockResolvedValue([])
  useAppStore.setState({ getCachedLinearTeams: linear.cached, listLinearTeams: linear.list })
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  vi.restoreAllMocks()
  cleanup()
})

describe('TaskPage provider metadata', () => {
  it('reports a failed Jira project read and clears it on retry', async () => {
    transport.jiraListProjects.mockRejectedValueOnce(new Error('offline'))
    const { result } = renderHook(() => useTaskPageProviderMetadata(fixture()))
    await waitFor(() => expect(result.current.jiraProjectList.jiraProjectsError).toBe(true))
    expect(result.current.jiraProjectList.availableJiraProjects).toEqual([])

    transport.jiraListProjects.mockResolvedValueOnce([PROJECT])
    await act(async () => result.current.jiraProjectList.retryJiraProjects())

    await waitFor(() => expect(result.current.jiraProjectList.jiraProjectsError).toBe(false))
    expect(result.current.jiraProjectList.availableJiraProjects).toEqual([PROJECT])
  })

  it('keeps the last Jira project list while a retry is in flight', async () => {
    transport.jiraListProjects.mockResolvedValueOnce([PROJECT])
    const { result } = renderHook(() => useTaskPageProviderMetadata(fixture()))
    await waitFor(() =>
      expect(result.current.jiraProjectList.availableJiraProjects).toEqual([PROJECT])
    )

    let resolveRetry: (projects: JiraProject[]) => void = () => {}
    transport.jiraListProjects.mockImplementationOnce(
      () =>
        new Promise<JiraProject[]>((resolve) => {
          resolveRetry = resolve
        })
    )
    await act(async () => result.current.jiraProjectList.retryJiraProjects())

    expect(result.current.jiraProjectList.availableJiraProjects).toEqual([PROJECT])
    expect(result.current.jiraProjectList.jiraProjectsLoading).toBe(false)

    await act(async () => resolveRetry([PROJECT, OTHER_PROJECT]))
    expect(result.current.jiraProjectList.availableJiraProjects).toEqual([PROJECT, OTHER_PROJECT])
  })

  it('drops a failed Jira project read when the site changes', async () => {
    transport.jiraListProjects.mockRejectedValueOnce(new Error('offline'))
    const { result, rerender } = renderHook(
      ({ siteId }: { siteId: string }) =>
        useTaskPageProviderMetadata(fixture({ selectedJiraSiteId: siteId })),
      { initialProps: { siteId: 'site-1' } }
    )
    await waitFor(() => expect(result.current.jiraProjectList.jiraProjectsError).toBe(true))

    // Why held: the switch clears the error before the site-2 read lands, so waiting on it alone races.
    let resolveSiteTwoRead: (projects: JiraProject[]) => void = () => {}
    transport.jiraListProjects.mockImplementationOnce(
      () =>
        new Promise<JiraProject[]>((resolve) => {
          resolveSiteTwoRead = resolve
        })
    )
    rerender({ siteId: 'site-2' })

    expect(result.current.jiraProjectList.jiraProjectsLoading).toBe(true)
    expect(result.current.jiraProjectList.jiraProjectsError).toBe(false)
    expect(result.current.jiraProjectList.availableJiraProjects).toEqual([])

    await act(async () => resolveSiteTwoRead([OTHER_PROJECT]))
    expect(result.current.jiraProjectList.availableJiraProjects).toEqual([OTHER_PROJECT])
    expect(result.current.jiraProjectList.jiraProjectsError).toBe(false)
  })

  it('reports a failed Linear team read instead of an empty team list', async () => {
    linear.list.mockRejectedValue(new Error('offline'))
    const { result } = renderHook(() =>
      useTaskPageProviderMetadata(fixture({ taskSource: 'linear' }))
    )

    await waitFor(() => expect(result.current.linearTeams.linearTeamsError).toBe(true))
    expect(linear.list).toHaveBeenCalledWith(
      'workspace-1',
      expect.objectContaining({ rejectReadError: true })
    )
  })
})

import type { TaskPageGroups } from './task-page-groups'
import { appStoreActions } from '@/store/actions'
import { useState, useEffect, useRef, useCallback } from 'react'
import type { LinearTeam } from '../../../../shared/linear/workspace-types'
import type { JiraProject } from '../../../../shared/jira/jira-types'
import { jiraListProjects } from '@/runtime/jira/runtime-jira-client'
import { defaultScopeHost } from '@/runtime/hosts/selection/default-creation-host'
import { useAppStore } from '@/store'

const EMPTY_JIRA_PROJECTS: JiraProject[] = []
const EMPTY_LINEAR_TEAMS: LinearTeam[] = []

type JiraProjectsSnapshot = {
  scopeKey: string
  projects: JiraProject[]
  failed: boolean
}

export function useTaskPageProviderMetadata(
  groups: Pick<
    TaskPageGroups,
    'providerStatus' | 'accountScope' | 'sourceState' | 'sourceHosts' | 'resumeState'
  >
) {
  const { providerRuntimeContextKey, linearConnected, jiraConnected } = groups.providerStatus
  const { selectedLinearWorkspaceId, selectedJiraSiteId } = groups.accountScope
  const { taskSource } = groups.sourceState
  const { linearTaskSourceContext, jiraTaskSourceContext, jiraTaskSourceScopeKey } =
    groups.sourceHosts
  const { taskResumeApplied } = groups.resumeState
  const { getCachedLinearTeams, listLinearTeams } = appStoreActions
  // Fetch all teams; the current issue window may contain only a subset.
  const [availableTeams, setAvailableTeams] = useState<LinearTeam[]>([])
  const [linearTeamsError, setLinearTeamsError] = useState(false)
  const [linearTeamRefreshNonce, setLinearTeamRefreshNonce] = useState(0)
  const previousLinearTeamRefreshNonceRef = useRef(linearTeamRefreshNonce)
  useEffect(() => {
    if (!taskResumeApplied) {
      return
    }
    if (taskSource !== 'linear' || !linearConnected) {
      setAvailableTeams(EMPTY_LINEAR_TEAMS)
      setLinearTeamsError(false)
      return
    }
    // Why: only an explicit refresh bypasses the team cache; a scope change may reuse it.
    const force = previousLinearTeamRefreshNonceRef.current !== linearTeamRefreshNonce
    previousLinearTeamRefreshNonceRef.current = linearTeamRefreshNonce
    let cancelled = false
    const cachedTeams = getCachedLinearTeams(selectedLinearWorkspaceId, {
      sourceContext: linearTaskSourceContext
    })
    // On workspace switch, replace prior teams with that workspace’s cache while fetching.
    setAvailableTeams(cachedTeams ?? EMPTY_LINEAR_TEAMS)
    setLinearTeamsError(false)
    void listLinearTeams(selectedLinearWorkspaceId, {
      sourceContext: linearTaskSourceContext,
      force,
      // Why: the store otherwise resolves a failed read as an empty list, which reads as "no teams".
      rejectReadError: true
    })
      .then((teams) => {
        if (!cancelled) {
          setAvailableTeams(teams)
        }
      })
      .catch((reason: unknown) => {
        if (!cancelled) {
          setLinearTeamsError(true)
          console.warn('[TaskPage] Failed to fetch Linear teams', reason)
        }
      })
    return () => {
      cancelled = true
    }
  }, [
    taskSource,
    linearConnected,
    selectedLinearWorkspaceId,
    linearTeamRefreshNonce,
    taskResumeApplied,
    getCachedLinearTeams,
    listLinearTeams,
    linearTaskSourceContext
  ])
  const retryLinearTeams = useCallback(() => setLinearTeamRefreshNonce((n) => n + 1), [])
  const jiraProjectsEnabled = taskResumeApplied && taskSource === 'jira' && jiraConnected
  // Why scope-keyed: a refresh must keep the last list, while a site or host change must drop it.
  const jiraProjectsScopeKey = JSON.stringify([
    taskSource,
    jiraConnected,
    selectedJiraSiteId,
    jiraTaskSourceScopeKey
  ])
  const [jiraProjectsSnapshot, setJiraProjectsSnapshot] = useState<JiraProjectsSnapshot | null>(
    null
  )
  const [jiraProjectsRefreshNonce, setJiraProjectsRefreshNonce] = useState(0)
  const [jiraProjectsLoadingScopeKey, setJiraProjectsLoadingScopeKey] = useState<string | null>(
    null
  )
  useEffect(() => {
    if (!jiraProjectsEnabled) {
      // Why: re-enabling the source re-reads, so a previous failure must not flash before it lands.
      setJiraProjectsSnapshot((previous) => previous && { ...previous, failed: false })
      return
    }
    let cancelled = false
    setJiraProjectsLoadingScopeKey(jiraProjectsScopeKey)
    // Why: key on the default host, not on every setting. An unrelated setting change emptied this
    // list and reset an open new issue form.
    void jiraListProjects(
      jiraTaskSourceContext ?? defaultScopeHost(useAppStore.getState().settings),
      selectedJiraSiteId
    )
      .then((projects) => {
        if (!cancelled) {
          setJiraProjectsSnapshot({ scopeKey: jiraProjectsScopeKey, projects, failed: false })
        }
      })
      .catch((reason: unknown) => {
        if (!cancelled) {
          // Why: a failed refresh keeps the last known list so creation stays available.
          setJiraProjectsSnapshot((previous) => ({
            scopeKey: jiraProjectsScopeKey,
            projects:
              previous?.scopeKey === jiraProjectsScopeKey ? previous.projects : EMPTY_JIRA_PROJECTS,
            failed: true
          }))
          console.warn('[TaskPage] Failed to fetch Jira projects', reason)
        }
      })
      .finally(() => {
        if (!cancelled) {
          setJiraProjectsLoadingScopeKey((current) =>
            current === jiraProjectsScopeKey ? null : current
          )
        }
      })
    return () => {
      cancelled = true
    }
  }, [
    providerRuntimeContextKey,
    jiraProjectsEnabled,
    jiraProjectsScopeKey,
    jiraProjectsRefreshNonce,
    selectedJiraSiteId,
    jiraTaskSourceContext
  ])
  const retryJiraProjects = useCallback(() => setJiraProjectsRefreshNonce((n) => n + 1), [])
  const jiraProjectsInScope =
    jiraProjectsEnabled && jiraProjectsSnapshot?.scopeKey === jiraProjectsScopeKey
      ? jiraProjectsSnapshot
      : null
  const availableJiraProjects = jiraProjectsInScope?.projects ?? EMPTY_JIRA_PROJECTS
  const jiraProjectsError = jiraProjectsInScope?.failed ?? false
  // Why: only unknown projects disable creation; a background refresh keeps the picker usable.
  const jiraProjectsLoading =
    jiraProjectsEnabled &&
    jiraProjectsLoadingScopeKey === jiraProjectsScopeKey &&
    availableJiraProjects.length === 0

  return {
    linearTeams: {
      availableTeams,
      setAvailableTeams,
      setLinearTeamRefreshNonce,
      linearTeamsError,
      retryLinearTeams
    },
    jiraProjectList: {
      availableJiraProjects,
      jiraProjectsLoading,
      jiraProjectsError,
      retryJiraProjects
    }
  }
}

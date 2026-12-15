import { useMemo } from 'react'
import {
  canHidePoppedOut,
  isProjectWindow,
  isSingleWorkspaceWindow
} from '@/lib/workspace/ownership/window-ownership-client'
import { useAppStore } from '@/store'
import { useAppStoreFields, useAppStoreKey } from '@/store/use-app-store-keys'
import { summarizeActiveWorkspaceFilters } from '../../../../../../shared/workspace-view/workspace-row-filters'
import { isRepoHidden } from '../../../../../../shared/project/catalog/hidden-projects'
import { selectSidebarFilterState, sidebarWorkspaceRowFilters } from './sidebar-filter-actions'

export function useWorkspaceOptionsFilterBadge(): {
  hasAnyFilter: boolean
  activeFilterCount: number
  showClearProjectFilter: boolean
} {
  const projectScoped = isProjectWindow() || isSingleWorkspaceWindow()
  const canHide = canHidePoppedOut()
  const filterState = useAppStore(selectSidebarFilterState)
  const workspaceStatuses = useAppStoreKey('workspaceStatuses')
  const repos = useAppStoreFields(['filterRepoIds', 'repos'], (s) =>
    !projectScoped && s.filterRepoIds.length > 0 ? s.repos : null
  )
  const { listedRepoIds, hiddenRepoIds } = useMemo(() => {
    const listedRepoIds: string[] = []
    const hiddenRepoIds = new Set<string>()
    if (repos) {
      for (const repo of repos) {
        if (isRepoHidden(repo)) {
          hiddenRepoIds.add(repo.id)
        } else {
          listedRepoIds.push(repo.id)
        }
      }
      if (hiddenRepoIds.size > 0) {
        // A project ID is fully hidden only when every registration is hidden.
        for (const id of listedRepoIds) {
          hiddenRepoIds.delete(id)
        }
      }
    }
    return { listedRepoIds, hiddenRepoIds }
  }, [repos])
  return useMemo(() => {
    const { activeFilterCount, showClearProjectFilter } = summarizeActiveWorkspaceFilters(
      sidebarWorkspaceRowFilters(filterState, { ignoreProjectAndHost: projectScoped }),
      listedRepoIds,
      (id) => hiddenRepoIds.has(id)
    )
    const poppedOutCount = canHide && filterState.hidePoppedOutWorkspaces === true ? 1 : 0
    // The status filter is fork-only and not a shared filter key. A status removed
    // elsewhere leaves a stale id behind, so only count ids that still exist.
    const hiddenStatusIds = filterState.hiddenWorkspaceStatusIds ?? []
    let hiddenStatusCount = 0
    for (const status of workspaceStatuses) {
      if (hiddenStatusIds.includes(status.id)) {
        hiddenStatusCount += 1
      }
    }
    const totalActiveFilterCount = activeFilterCount + poppedOutCount + hiddenStatusCount
    return {
      hasAnyFilter: totalActiveFilterCount > 0,
      activeFilterCount: totalActiveFilterCount,
      showClearProjectFilter: !projectScoped && showClearProjectFilter
    }
  }, [canHide, filterState, listedRepoIds, hiddenRepoIds, projectScoped, workspaceStatuses])
}

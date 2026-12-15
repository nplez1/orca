import { useMemo } from 'react'
import { useAppStore } from '@/store'
import { summarizeActiveWorkspaceFilters } from '../../../../../../shared/workspace-view/workspace-row-filters'
import { isRepoHidden } from '../../../../../../shared/project/catalog/hidden-projects'
import { selectSidebarFilterState, sidebarWorkspaceRowFilters } from './sidebar-filter-actions'

export function useWorkspaceOptionsFilterBadge(): {
  hasAnyFilter: boolean
  activeFilterCount: number
  showClearProjectFilter: boolean
} {
  const filterState = useAppStore(selectSidebarFilterState)
  const repos = useAppStore((s) => s.repos)
  const workspaceStatuses = useAppStore((s) => s.workspaceStatuses)
  const hasProjectSelection = filterState.filterRepoIds.length > 0
  const { listedRepoIds, hiddenRepoIds } = useMemo(() => {
    const listedRepoIds: string[] = []
    const hiddenRepoIds = new Set<string>()
    if (hasProjectSelection) {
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
  }, [hasProjectSelection, repos])
  return useMemo(() => {
    const { activeFilterCount, projectFilterCount, selectedRepoCount } =
      summarizeActiveWorkspaceFilters(
        sidebarWorkspaceRowFilters(filterState),
        listedRepoIds,
        (id) => hiddenRepoIds.has(id)
      )
    // The status filter is fork-only and not a shared filter key. A status removed
    // elsewhere leaves a stale id behind, so only count ids that still exist.
    const hiddenStatusIds = filterState.hiddenWorkspaceStatusIds ?? []
    let hiddenStatusCount = 0
    for (const status of workspaceStatuses) {
      if (hiddenStatusIds.includes(status.id)) {
        hiddenStatusCount += 1
      }
    }
    const totalFilterCount = activeFilterCount + hiddenStatusCount
    return {
      hasAnyFilter: totalFilterCount > 0,
      activeFilterCount: totalFilterCount,
      showClearProjectFilter:
        projectFilterCount > 0 && (listedRepoIds.length <= 1 || selectedRepoCount === 0)
    }
  }, [filterState, listedRepoIds, hiddenRepoIds, workspaceStatuses])
}

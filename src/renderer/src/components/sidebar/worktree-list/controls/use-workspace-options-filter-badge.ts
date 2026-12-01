import { useMemo } from 'react'
import { useAppStore } from '@/store'
import { countActiveWorkspaceFilters } from '../../../../../../shared/workspace-view/workspace-row-filters'
import { withoutHiddenRepos } from '../../../../../../shared/project/catalog/hidden-projects'
import { selectSidebarFilterState, sidebarWorkspaceRowFilters } from './sidebar-filter-actions'

const EMPTY_REPO_IDS: readonly string[] = []

export function useWorkspaceOptionsFilterBadge(): {
  hasAnyFilter: boolean
  activeFilterCount: number
} {
  const filterState = useAppStore(selectSidebarFilterState)
  const repos = useAppStore((s) => s.repos)
  const workspaceStatuses = useAppStore((s) => s.workspaceStatuses)
  const activeFilterCount = useMemo(() => {
    const sharedCount = countActiveWorkspaceFilters(
      sidebarWorkspaceRowFilters(filterState),
      // A filter id with no listed copy filters nothing, so it does not count.
      filterState.filterRepoIds.length === 0
        ? EMPTY_REPO_IDS
        : withoutHiddenRepos(repos).map((repo) => repo.id)
    )
    // The status filter is fork-only and not a shared filter key. A status removed
    // elsewhere leaves a stale id behind, so only count ids that still exist.
    let hiddenStatusCount = 0
    for (const status of workspaceStatuses) {
      if (filterState.hiddenWorkspaceStatusIds.includes(status.id)) {
        hiddenStatusCount += 1
      }
    }
    return sharedCount + hiddenStatusCount
  }, [filterState, repos, workspaceStatuses])
  return {
    hasAnyFilter: activeFilterCount > 0,
    activeFilterCount
  }
}

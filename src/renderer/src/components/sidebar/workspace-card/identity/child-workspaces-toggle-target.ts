import { getIndexedRepoMap } from '@/store/repos/repository-catalog-index'
import { getWorktreeOnHostFromState } from '@/store/workspaces/selection/worktree-on-host-selector'
import type { AppState } from '@/store/types'
import {
  readRuntimeStatuses,
  type RuntimeStatuses
} from '@/store/slices/runtime-status/views/runtime-status-owner'
import { getWorktreeHostIdentity } from '../../../../../../shared/worktree/host-qualified-identity'
import type { Worktree } from '../../../../../../shared/worktree/types'
import { getHoveredWorkspaceIdentity } from './hovered-workspace-identity'
import { computeRenderedSidebarRows } from '../../worktree-list/listing/rendered-sidebar-worktree-order'
import { getPublishedLineageFoldKeys } from '../../worktree-list/listing/visible-worktrees'
import {
  indexLineageFoldKeys,
  mergeSameBranchRows,
  shouldMergeSameBranchCards
} from '../../worktree-list/grouping/same-branch-row-merge'
import { buildProjectGroupingIndex } from '../../../../../../shared/sidebar-list/sections/project-section-grouping'
import { getProjectHostSetupProjectionFromState } from '@/store/projects/project-host-setup-selector'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../../../shared/execution-host/execution-host'
import type { Row } from '../../../../../../shared/sidebar-list/row-types'
import { computeVisibleWorktrees } from '@/lib/workspace/sidebar-visibility/compute-visible-worktrees'
import { buildVisibleWorktreeOptionsFromState } from '@/lib/workspace/sidebar-visibility/visible-worktree-options-from-state'
import { getWorktreeLineageGroupKey } from '../../../../../../shared/sidebar-list/sections/group-keys'
import { getSidebarLineageParentsByIdentity } from '../../../../../../shared/sidebar-list/lineage/worktree-lineage-projection'
import { isActiveSidebarWorkspace } from '../../../../../../shared/sidebar-list/selection/active-workspace'
import { selectSidebarLineageParentIdentities } from '@/store/slices/worktrees/metadata/cross-store-lineage-parents'
import {
  buildRowsByHostIdentity,
  type CrossStoreLineageInputs
} from '@/store/slices/worktrees/metadata/cross-store-lineage-records'
import {
  selectFolderWorkspaces,
  selectWorktreesByRepo
} from '@/store/workspaces/catalog/workspace-record-fields'

type ChildWorkspacesToggleState = CrossStoreLineageInputs &
  Pick<AppState, 'activeWorkspaceExecutionHostId' | 'activeWorktreeId' | 'folderWorkspaces'>
type HoverDocument = NonNullable<Parameters<typeof getHoveredWorkspaceIdentity>[0]>

function resolveTargetWorktree(
  state: ChildWorkspacesToggleState,
  rows: ReadonlyMap<string, Worktree>,
  doc: HoverDocument
): Worktree | undefined {
  const hovered = getHoveredWorkspaceIdentity(doc)
  if (hovered) {
    return rows.get(hovered.hostIdentity)
  }
  const { activeWorktreeId: worktreeId, activeWorkspaceExecutionHostId: hostId } = state
  if (!worktreeId) {
    return undefined
  }
  const exact = getWorktreeOnHostFromState(state, worktreeId, hostId ?? undefined)
  if (exact) {
    return exact
  }
  // Folder rows, and SSH rows a paired server activates under its own host id.
  const matches = [...rows.values()].filter((row) =>
    isActiveSidebarWorkspace(row, { worktreeId, hostId })
  )
  return matches.length === 1 ? matches[0] : undefined
}

export function resolveChildWorkspacesToggleGroupKeys(
  state: ChildWorkspacesToggleState,
  renderedChipKeys: ReadonlyMap<string, readonly string[]>,
  doc: HoverDocument = document
): readonly string[] | null {
  // Folder workspaces are sidebar rows too: they own chips and parent worktrees.
  const rows = buildRowsByHostIdentity(selectWorktreesByRepo(state), selectFolderWorkspaces(state))
  const target = resolveTargetWorktree(state, rows, doc)
  if (!target || target.isArchived) {
    return null
  }
  const ownKeys = renderedChipKeys.get(getWorktreeLineageGroupKey(target))
  if (ownKeys) {
    return ownKeys
  }
  const parent = getSidebarLineageParentsByIdentity(
    state.worktreeLineageById,
    rows,
    selectSidebarLineageParentIdentities(state, readRuntimeStatuses())
  ).get(getWorktreeHostIdentity(target))
  const parentKeys = parent ? renderedChipKeys.get(getWorktreeLineageGroupKey(parent)) : undefined
  return parentKeys ?? null
}

function indexRenderedLineageFoldKeys(
  rows: Parameters<typeof indexLineageFoldKeys>[0]
): Map<string, readonly string[]> {
  const keys = indexLineageFoldKeys(rows)
  for (const row of rows) {
    if (
      row.type !== 'folder-workspace' ||
      (row.lineageChildCount ?? 0) <= 0 ||
      !row.lineageGroupKey
    ) {
      continue
    }
    keys.set(row.lineageGroupKey, [row.lineageGroupKey])
  }
  return keys
}

/** Uses mounted rows so temporary reveal and drag policies match the existing chip. */
export function getRenderedLineageChipKeys(
  state: AppState,
  statuses: RuntimeStatuses
): ReadonlyMap<string, readonly string[]> {
  const published = getPublishedLineageFoldKeys()
  if (published !== null) {
    return published
  }
  const visibleWorktrees = computeVisibleWorktrees(
    selectWorktreesByRepo(state),
    [],
    buildVisibleWorktreeOptionsFromState(state, statuses, getIndexedRepoMap(state.repos))
  )
  const rows = computeRenderedSidebarRows(state, statuses, visibleWorktrees)
  if (!shouldMergeSameBranchCards(state)) {
    return indexRenderedLineageFoldKeys(rows)
  }
  const projection = getProjectHostSetupProjectionFromState(state)
  return indexRenderedLineageFoldKeys(
    mergeSameBranchRows(
      rows.filter((row): row is Row => row.type !== 'host-header'),
      getIndexedRepoMap(state.repos),
      buildProjectGroupingIndex({
        projects: projection.projects,
        projectHostSetups: projection.setups
      }),
      LOCAL_EXECUTION_HOST_ID,
      undefined,
      state.collapsedGroups
    )
  )
}

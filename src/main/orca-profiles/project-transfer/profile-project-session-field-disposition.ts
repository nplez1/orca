/* eslint-disable max-lines -- Why: upstream-owned file from the 2026-12 sync (upstream e7e41da89 has 276 lines, budget 300); the fork's delta takes it to 392. Exempted rather than split, per LOCAL-PATCHES.md section local(lint). */
import type { WorkspaceSessionState } from '../../../shared/workspace-session/workspace-session-state-types'

export type SessionFieldRepoRemovalDisposition =
  /** Delete map keys belonging to the repo. */
  | 'prunedByOwnerKey'
  /** Prune by derived IDs, pane keys or scalar rules. */
  | 'prunedByBespokeRule'
  /** Untouched here; entries below distinguish other pruning paths from known residue. */
  | 'notRepoScoped'

export type SessionFieldTransferDisposition =
  /** Rekey to the destination repo and clone values. */
  | 'copiedByOwnerKey'
  /** Copy with element-level rekeying or filtering. */
  | 'copiedByBespokeRule'
  /** Source-profile-only entities cannot transfer. */
  | 'notTransferred'

export type SessionFieldWorkspaceRemovalDisposition =
  /** Delete the removed workspace's key. */
  | 'ownerKey'
  /** Delete entries keyed by the removed workspace's terminal tab IDs. */
  | 'ownerTabKey'
  /** Delete `tabId:leafId` entries of the removed workspace's terminal tabs. */
  | 'ownerPaneKey'
  /** Delete entries whose record names the removed workspace. */
  | 'ownerRow'
  /** Removed by a rule in removeWorkspaceSessionOwners. */
  | 'bespoke'
  /** Not workspace-scoped. */
  | 'kept'

/** What host-settings replication does with a field when the main replicates to a paired host. */
export type SessionFieldHostSyncDisposition =
  /** The main's value wins and the host applies it. */
  | 'replicated'
  /** Never leaves or arrives: it describes the host it is stored on. */
  | 'hostLocal'
  /** Fills a host that holds nothing, and never overwrites a deliberate local value. */
  | 'replicatedOnlyIfEmpty'

type SessionFieldDisposition = {
  onRepoRemoval: SessionFieldRepoRemovalDisposition
  onTransfer: SessionFieldTransferDisposition
  onWorkspaceRemoval: SessionFieldWorkspaceRemovalDisposition
}

/**
 * Every persisted session field, and what the repo-removal and project-transfer paths owe it.
 *
 * Why this exists: `clientHostedBrowserPagesByWorktree` was added to the session type and then
 * missed by three separate prune paths, because nothing made handling it mandatory. Classification
 * is now a compile error to skip, and the two owner-keyed lists below are what those paths
 * actually iterate -- so a field marked `prunedByOwnerKey` is pruned by construction.
 *
 * Not covered: `mergeWorkspaceSessions`, the apply side of a transfer, is still a hand-written
 * field list. It is safe for this field only because `extractSessionForTransfer` never emits it --
 * classify a new field as transferable and that merge has to be edited by hand.
 */
export const WORKSPACE_SESSION_FIELD_DISPOSITION = {
  // Residue: renderer reads validate this ID against live repos, so dead IDs resolve to none.
  activeRepoId: {
    onRepoRemoval: 'notRepoScoped',
    onTransfer: 'notTransferred',
    onWorkspaceRemoval: 'kept'
  },
  activeWorkspaceKey: {
    onRepoRemoval: 'prunedByBespokeRule',
    onTransfer: 'copiedByBespokeRule',
    onWorkspaceRemoval: 'bespoke'
  },
  activeWorkspaceExecutionHostId: {
    onRepoRemoval: 'notRepoScoped',
    onTransfer: 'notTransferred',
    onWorkspaceRemoval: 'kept'
  },
  activeWorktreeId: {
    onRepoRemoval: 'prunedByBespokeRule',
    onTransfer: 'copiedByBespokeRule',
    onWorkspaceRemoval: 'bespoke'
  },
  // Owner removal clears this when its tab dies; repo removal can leave it stale.
  activeTabId: {
    onRepoRemoval: 'notRepoScoped',
    onTransfer: 'notTransferred',
    onWorkspaceRemoval: 'bespoke'
  },
  tabsByWorktree: {
    onRepoRemoval: 'prunedByBespokeRule',
    onTransfer: 'copiedByBespokeRule',
    onWorkspaceRemoval: 'bespoke'
  },
  // Follow tab IDs removed or carried by terminal maps.
  terminalLayoutsByTabId: {
    onRepoRemoval: 'prunedByBespokeRule',
    onTransfer: 'copiedByBespokeRule',
    onWorkspaceRemoval: 'ownerTabKey'
  },
  localOnlyScrollbackByTabId: {
    onRepoRemoval: 'prunedByBespokeRule',
    onTransfer: 'copiedByBespokeRule',
    onWorkspaceRemoval: 'ownerTabKey'
  },
  activeWorktreeIdsOnShutdown: {
    onRepoRemoval: 'prunedByBespokeRule',
    onTransfer: 'copiedByBespokeRule',
    onWorkspaceRemoval: 'bespoke'
  },
  openFilesByWorktree: {
    onRepoRemoval: 'prunedByOwnerKey',
    onTransfer: 'copiedByBespokeRule',
    onWorkspaceRemoval: 'ownerKey'
  },
  activeFileIdByWorktree: {
    onRepoRemoval: 'prunedByOwnerKey',
    onTransfer: 'copiedByOwnerKey',
    onWorkspaceRemoval: 'ownerKey'
  },
  markdownFrontmatterVisible: {
    onRepoRemoval: 'prunedByBespokeRule',
    onTransfer: 'copiedByBespokeRule',
    onWorkspaceRemoval: 'bespoke'
  },
  browserTabsByWorktree: {
    onRepoRemoval: 'prunedByBespokeRule',
    onTransfer: 'copiedByBespokeRule',
    onWorkspaceRemoval: 'bespoke'
  },
  // Follow browser workspace IDs resolved above.
  browserPagesByWorkspace: {
    onRepoRemoval: 'prunedByBespokeRule',
    onTransfer: 'copiedByBespokeRule',
    onWorkspaceRemoval: 'bespoke'
  },
  activeBrowserTabIdByWorktree: {
    onRepoRemoval: 'prunedByOwnerKey',
    onTransfer: 'copiedByOwnerKey',
    onWorkspaceRemoval: 'ownerKey'
  },
  // Paired devices/browser profiles are source-scoped; copying rows would strand unavailable tabs.
  clientHostedBrowserPagesByWorktree: {
    onRepoRemoval: 'prunedByOwnerKey',
    onTransfer: 'notTransferred',
    onWorkspaceRemoval: 'ownerKey'
  },
  // Environment cleanup debt outlives individual repos.
  clientHostedBrowserCloseIntentsByEnvironment: {
    onRepoRemoval: 'notRepoScoped',
    onTransfer: 'notTransferred',
    onWorkspaceRemoval: 'kept'
  },
  pairedTerminalTabCloseIntentsByEnvironment: {
    onRepoRemoval: 'notRepoScoped',
    onTransfer: 'notTransferred',
    onWorkspaceRemoval: 'kept'
  },
  activeTabTypeByWorktree: {
    onRepoRemoval: 'prunedByOwnerKey',
    onTransfer: 'copiedByOwnerKey',
    onWorkspaceRemoval: 'ownerKey'
  },
  browserUrlHistory: {
    onRepoRemoval: 'notRepoScoped',
    onTransfer: 'notTransferred',
    onWorkspaceRemoval: 'kept'
  },
  workspaceDocHistory: {
    onRepoRemoval: 'notRepoScoped',
    onTransfer: 'notTransferred',
    onWorkspaceRemoval: 'kept'
  },
  activeTabIdByWorktree: {
    onRepoRemoval: 'prunedByOwnerKey',
    onTransfer: 'copiedByOwnerKey',
    onWorkspaceRemoval: 'ownerKey'
  },
  unifiedTabs: {
    onRepoRemoval: 'prunedByOwnerKey',
    onTransfer: 'copiedByBespokeRule',
    onWorkspaceRemoval: 'ownerKey'
  },
  tabGroups: {
    onRepoRemoval: 'prunedByOwnerKey',
    onTransfer: 'copiedByBespokeRule',
    onWorkspaceRemoval: 'ownerKey'
  },
  tabGroupLayouts: {
    onRepoRemoval: 'prunedByOwnerKey',
    onTransfer: 'copiedByOwnerKey',
    onWorkspaceRemoval: 'ownerKey'
  },
  activeGroupIdByWorktree: {
    onRepoRemoval: 'prunedByOwnerKey',
    onTransfer: 'copiedByOwnerKey',
    onWorkspaceRemoval: 'ownerKey'
  },
  activeConnectionIdsAtShutdown: {
    onRepoRemoval: 'notRepoScoped',
    onTransfer: 'notTransferred',
    onWorkspaceRemoval: 'kept'
  },
  // Residue: neither path prunes removed tabs’ remote session IDs.
  remoteSessionIdsByTabId: {
    onRepoRemoval: 'notRepoScoped',
    onTransfer: 'notTransferred',
    onWorkspaceRemoval: 'ownerTabKey'
  },
  desktopRelayOwnerByTabId: {
    onRepoRemoval: 'notRepoScoped',
    onTransfer: 'notTransferred',
    onWorkspaceRemoval: 'ownerTabKey'
  },
  desktopRelayAdoptionVersion: {
    onRepoRemoval: 'notRepoScoped',
    onTransfer: 'notTransferred',
    onWorkspaceRemoval: 'kept'
  },
  lastVisitedAtByWorktreeId: {
    onRepoRemoval: 'prunedByOwnerKey',
    onTransfer: 'copiedByOwnerKey',
    onWorkspaceRemoval: 'bespoke'
  },
  tabListChangedAtByWorktree: {
    onRepoRemoval: 'prunedByOwnerKey',
    onTransfer: 'copiedByOwnerKey',
    onWorkspaceRemoval: 'ownerKey'
  },
  defaultTerminalTabsAppliedByWorktreeId: {
    onRepoRemoval: 'prunedByOwnerKey',
    onTransfer: 'copiedByOwnerKey',
    onWorkspaceRemoval: 'ownerKey'
  },
  // Owner scans prune by worktreeId, but cross-profile source removal has no scan and leaves residue.
  sleepingAgentSessionsByPaneKey: {
    onRepoRemoval: 'notRepoScoped',
    onTransfer: 'notTransferred',
    onWorkspaceRemoval: 'ownerRow'
  },
  terminalPtyIncarnationsByPaneKey: {
    onRepoRemoval: 'prunedByBespokeRule',
    onTransfer: 'copiedByBespokeRule',
    onWorkspaceRemoval: 'ownerPaneKey'
  },
  // Owner-key helpers also accept bare repo IDs.
  terminalTopologyRevisionByRepoId: {
    onRepoRemoval: 'prunedByOwnerKey',
    onTransfer: 'copiedByOwnerKey',
    onWorkspaceRemoval: 'bespoke'
  },
  terminalSurfaceTombstonesByPaneKey: {
    onRepoRemoval: 'prunedByBespokeRule',
    onTransfer: 'copiedByBespokeRule',
    onWorkspaceRemoval: 'ownerRow'
  },
  // Pruned by worktreeId during owner removal; transferred source residue clears on next profile load.
  closedTerminalTabTombstonesByTabId: {
    onRepoRemoval: 'notRepoScoped',
    onTransfer: 'notTransferred',
    onWorkspaceRemoval: 'ownerRow'
  },
  // Owner removal prunes by worktreeId; closed panes do not transfer.
  closedTerminalPanesByPaneKey: {
    onRepoRemoval: 'notRepoScoped',
    onTransfer: 'notTransferred',
    onWorkspaceRemoval: 'ownerRow'
  }
} as const satisfies Record<keyof WorkspaceSessionState, SessionFieldDisposition>

// Missing classifications would leak state belonging to removed projects.
type UnclassifiedSessionField = Exclude<
  keyof WorkspaceSessionState,
  keyof typeof WORKSPACE_SESSION_FIELD_DISPOSITION
>
const exhaustive: [UnclassifiedSessionField] extends [never] ? true : never = true
void exhaustive

export const SESSION_FIELDS = Object.keys(WORKSPACE_SESSION_FIELD_DISPOSITION).filter(
  (field): field is keyof WorkspaceSessionState => field in WORKSPACE_SESSION_FIELD_DISPOSITION
)

export const SESSION_FIELDS_PRUNED_BY_OWNER_KEY = SESSION_FIELDS.filter(
  (field) => WORKSPACE_SESSION_FIELD_DISPOSITION[field].onRepoRemoval === 'prunedByOwnerKey'
)

export const SESSION_FIELDS_COPIED_BY_OWNER_KEY = SESSION_FIELDS.filter(
  (field) => WORKSPACE_SESSION_FIELD_DISPOSITION[field].onTransfer === 'copiedByOwnerKey'
)

export function sessionFieldsRemovedWithWorkspace(
  disposition: SessionFieldWorkspaceRemovalDisposition
): (keyof WorkspaceSessionState)[] {
  return SESSION_FIELDS.filter(
    (field) => WORKSPACE_SESSION_FIELD_DISPOSITION[field].onWorkspaceRemoval === disposition
  )
}

/**
 * The `onHostSync` axis of every persisted session field: what one host replicates to another.
 *
 * Why a sibling table rather than a third key on `WORKSPACE_SESSION_FIELD_DISPOSITION`: those two
 * axes are per-field *profile* operations and every entry's comment explains them as a pair, so a
 * third key would mean rewriting all thirty-five comments to say nothing new. The two tables are
 * held to the same key set at both levels instead — the `satisfies` below is exhaustive over
 * `WorkspaceSessionState`, and `SessionFieldHostSyncKeysMatchDispositionKeys` refuses a table that
 * disagrees with its sibling — so a field added to one and forgotten in the other is a compile
 * error, which is the contract the whole table exists to keep.
 *
 * Almost everything here is `hostLocal`, and deliberately: the issue is settings and credentials,
 * not the workspace view. Which terminals, tabs and worktrees a host has open is local UI state,
 * and replicating it would fight the user on the machine they are sitting at. The two `...History`
 * maps are the exception, because they fill in a host that has nothing of its own.
 */
export const WORKSPACE_SESSION_HOST_SYNC_DISPOSITION = {
  activeRepoId: 'hostLocal',
  activeWorkspaceKey: 'hostLocal',
  activeWorkspaceExecutionHostId: 'hostLocal',
  activeWorktreeId: 'hostLocal',
  activeTabId: 'hostLocal',
  tabsByWorktree: 'hostLocal',
  terminalLayoutsByTabId: 'hostLocal',
  localOnlyScrollbackByTabId: 'hostLocal',
  activeWorktreeIdsOnShutdown: 'hostLocal',
  openFilesByWorktree: 'hostLocal',
  activeFileIdByWorktree: 'hostLocal',
  markdownFrontmatterVisible: 'hostLocal',
  browserTabsByWorktree: 'hostLocal',
  browserPagesByWorkspace: 'hostLocal',
  activeBrowserTabIdByWorktree: 'hostLocal',
  clientHostedBrowserPagesByWorktree: 'hostLocal',
  clientHostedBrowserCloseIntentsByEnvironment: 'hostLocal',
  // Why host-local for the same reason: this client's record of the closes it still owes.
  pairedTerminalTabCloseIntentsByEnvironment: 'hostLocal',
  activeTabTypeByWorktree: 'hostLocal',
  browserUrlHistory: 'replicatedOnlyIfEmpty',
  // Why host-local despite its name: the value stores a worktree id and an absolute file path, so it
  // resolves on this machine only — the table's first rule, applied to something that reads like
  // history.
  workspaceDocHistory: 'hostLocal',
  activeTabIdByWorktree: 'hostLocal',
  unifiedTabs: 'hostLocal',
  tabGroups: 'hostLocal',
  tabGroupLayouts: 'hostLocal',
  activeGroupIdByWorktree: 'hostLocal',
  activeConnectionIdsAtShutdown: 'hostLocal',
  remoteSessionIdsByTabId: 'hostLocal',
  // Why hostLocal, like `remoteSessionIdsByTabId`: main-owned bookkeeping about this desktop window's
  // relay writes, which says nothing about the host it replicates to.
  desktopRelayOwnerByTabId: 'hostLocal',
  desktopRelayAdoptionVersion: 'hostLocal',
  lastVisitedAtByWorktreeId: 'hostLocal',
  tabListChangedAtByWorktree: 'hostLocal',
  defaultTerminalTabsAppliedByWorktreeId: 'hostLocal',
  sleepingAgentSessionsByPaneKey: 'hostLocal',
  terminalPtyIncarnationsByPaneKey: 'hostLocal',
  terminalTopologyRevisionByRepoId: 'hostLocal',
  terminalSurfaceTombstonesByPaneKey: 'hostLocal',
  closedTerminalTabTombstonesByTabId: 'hostLocal',
  closedTerminalPanesByPaneKey: 'hostLocal'
} as const satisfies Record<keyof WorkspaceSessionState, SessionFieldHostSyncDisposition>

// Why: the two tables are one contract, so neither may gain a key the other has not seen.
type SessionFieldHostSyncKeysMatchDispositionKeys = [
  keyof typeof WORKSPACE_SESSION_HOST_SYNC_DISPOSITION
] extends [keyof typeof WORKSPACE_SESSION_FIELD_DISPOSITION]
  ? [keyof typeof WORKSPACE_SESSION_FIELD_DISPOSITION] extends [
      keyof typeof WORKSPACE_SESSION_HOST_SYNC_DISPOSITION
    ]
    ? true
    : never
  : never
// Exported rather than `void`ed so the assertion costs one line under this file's max-lines cap.
export const hostSyncKeysMatch: SessionFieldHostSyncKeysMatchDispositionKeys = true

// Why `SESSION_FIELDS` rather than a second `Object.keys` list: the two tables are pinned to the same
// key set by the assertion above and by test, so walking either one walks both.

// Why the explicit return type: the table's own type has no `replicated` member today, so indexing
// it directly narrows away the very value these filters test for and the comparison stops compiling.
function hostSyncDispositionOf(
  field: keyof WorkspaceSessionState
): SessionFieldHostSyncDisposition {
  return WORKSPACE_SESSION_HOST_SYNC_DISPOSITION[field]
}

/** The fields a host applies from the main, either always or only when it holds nothing. */
export const SESSION_FIELDS_REPLICATED_TO_HOSTS = SESSION_FIELDS.filter(
  (field) => hostSyncDispositionOf(field) === 'replicated'
)

export const SESSION_FIELDS_REPLICATED_ONLY_IF_EMPTY = SESSION_FIELDS.filter(
  (field) => hostSyncDispositionOf(field) === 'replicatedOnlyIfEmpty'
)

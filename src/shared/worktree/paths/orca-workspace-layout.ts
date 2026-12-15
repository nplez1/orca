/** Where Orca places a project's workspaces.
 *
 *  - `flat` — worktrees sit directly under the root.
 *  - `repo-nested` — `<root>/<container>/<name>`, the container being the checkout's folder, or the
 *    project folder holding it. fork-comment-ok: the second shape is the fork's nesting change.
 *  - `project-folder` — one folder per project, holding the primary checkout and every
 *    worktree: `<root>/<projectFolder>/<defaultBranch>` and `<root>/<projectFolder>/<name>`.
 */
export const WORKTREE_LAYOUT_MODES = ['flat', 'repo-nested', 'project-folder'] as const

export type WorktreeLayoutMode = (typeof WORKTREE_LAYOUT_MODES)[number]

export type OrcaWorkspaceLayout = {
  path: string
  nestWorkspaces: boolean
  /** Absent on records written before the layout mode existed — read those through
   *  `resolveWorktreeLayoutMode`, which derives the mode from `nestWorkspaces`. */
  worktreeLayoutMode?: WorktreeLayoutMode
}

/** The settings slice carrying the placement rule for new workspaces. Declared here so
 *  `GlobalSettings` can intersect it instead of growing its own line budget. */
export type OrcaWorkspaceLayoutSettings = {
  /** Placement rule for new workspaces. Kept optional so a settings file written before
   *  the mode existed stays readable — resolve it with `resolveWorktreeLayoutMode`. */
  worktreeLayoutMode?: WorktreeLayoutMode
}

export const DEFAULT_WORKTREE_LAYOUT_MODE: WorktreeLayoutMode = 'project-folder'

/**
 * Read a layout mode from anything carrying one, including the two legacy shapes that
 * predate it: a settings object whose `nestWorkspaces` is the only switch, and a
 * persisted `OrcaWorkspaceLayout` or `orcaCreationWorkspaceLayout` written the same way.
 *
 * `nestWorkspaces: false` was flat and `true` was repo-nested, so the derivation keeps
 * every previously-created workspace in the mode it was actually created under. An absent
 * boolean reads as repo-nested, matching the historical default.
 */
export function resolveWorktreeLayoutMode(settings: {
  worktreeLayoutMode?: WorktreeLayoutMode
  nestWorkspaces?: boolean
}): WorktreeLayoutMode {
  if (settings.worktreeLayoutMode) {
    return settings.worktreeLayoutMode
  }
  return settings.nestWorkspaces === false ? 'flat' : 'repo-nested'
}

/** The legacy boolean a mode has to keep agreeing with, so older readers stay correct. */
export function layoutModeNestsWorkspaces(mode: WorktreeLayoutMode): boolean {
  return mode !== 'flat'
}

/** True when `path` is a container holding one project's primary checkout and worktrees. */
export function isProjectFolderLayout(mode: WorktreeLayoutMode): boolean {
  return mode === 'project-folder'
}

// fork-comment-ok: placement rule; only `flat` leaves the checkout in the parent the user picked.
export function layoutNestsPrimaryCheckout(mode: WorktreeLayoutMode): boolean {
  return mode !== 'flat'
}

export function normalizeWorkspaceDirHistory(value: unknown): OrcaWorkspaceLayout[] {
  return Array.isArray(value) ? value.filter(isOrcaWorkspaceLayout) : []
}

function isOrcaWorkspaceLayout(value: unknown): value is OrcaWorkspaceLayout {
  return (
    typeof value === 'object' &&
    value !== null &&
    'path' in value &&
    typeof value.path === 'string' &&
    'nestWorkspaces' in value &&
    typeof value.nestWorkspaces === 'boolean'
  )
}

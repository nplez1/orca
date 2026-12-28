/* eslint-disable max-lines -- Why: the 2026-12-20 upstream merge's deadlined-logic additions pushed this upstream-owned file past 300 lines. */
import { resolve, relative, isAbsolute, sep, win32 } from 'node:path'
import type { GlobalSettings } from '../../../shared/settings/global-settings-types'
import {
  isProjectFolderLayout,
  layoutModeNestsWorkspaces,
  resolveWorktreeLayoutMode,
  type OrcaWorkspaceLayout,
  type WorktreeLayoutMode
} from '../../../shared/worktree/paths/orca-workspace-layout'
import type { Repo } from '../../../shared/repository/repo-types'
import {
  adoptExistingDirectoryName,
  getRuntimePathOps,
  projectContainerRoot,
  resolveNestedRepoContainerName,
  resolveProjectFolderName
} from '../../ipc/project-folder-placement'
import { getWslHome, getWslHomeAsync } from '../../wsl/discovery/distro-catalog'
import { parseWslPath } from '../../wsl/filesystem/unc-path-access'
import {
  isWindowsAbsolutePathLike,
  resolveRuntimePath
} from '../../../shared/file-access/cross-platform-path'
import { isWslUncPath, resolveWslRepoWorktreeBasePath } from '../../../shared/file-access/wsl-paths'
import type { WorktreePathSettings as BaseWorktreePathSettings } from './worktree-path-settings'

export {
  resolveNestedRepoContainerName,
  resolveProjectFolderName
} from '../../ipc/project-folder-placement'
export {
  getWorktreeNameGitPlatform,
  sanitizeWorktreeName,
  sanitizeWorktreeBranchName
} from './worktree-name-sanitization'

type WorktreePathSettings = BaseWorktreePathSettings & {
  /** Required, not optional: a placement path that forgot the mode would silently fall back
   *  to legacy nesting, so the type makes every call site state it. */
  worktreeLayoutMode: WorktreeLayoutMode
  // fork-comment-ok: the container leaf, resolved by `getWorktreePathSettings` for nested layouts.
  projectFolderName?: string
  /** Whether that container's base came from this repo's own `worktreeBasePath`. */
  projectFolderBaseIsRepoScoped?: boolean
}
// fork-comment-ok: fork-only placement rule; the why must sit above the code a sync rewrites.
/** Settings a root can be resolved from. The layout fields stay optional here because a bare
 *  root resolution (no repo in hand) legitimately reads as legacy. */
type WorkspaceRootSettings = {
  workspaceDir: string
  wslMirrorDistro?: string
  worktreeLayoutMode?: WorktreeLayoutMode
  projectFolderName?: string
  projectFolderBaseIsRepoScoped?: boolean
}
type WorktreeLayoutSettings = Pick<GlobalSettings, 'nestWorkspaces' | 'workspaceDir'> & {
  worktreeLayoutMode?: WorktreeLayoutMode
  projectFolderName?: string
  projectFolderBaseIsRepoScoped?: boolean
  wslMirrorDistro?: string
}
type WorktreeBasePathRepo = Pick<Repo, 'path' | 'worktreeBasePath'> & {
  displayName?: string | null
}

export {
  computeBranchName,
  getConfiguredBranchPrefix,
  computeValidatedBranchName
} from '../creation/worktree-branch-name'
export { mergeWorktree } from '../catalog/worktree-metadata-merge'

export {
  resolveWorktreeCreateDisplayName,
  resolveWorktreeCreateDisplayNameRequest,
  resolveWorktreeCreateDisplayNameMeta,
  sanitizeWorktreeDisplayName,
  shouldSetDisplayName
} from '../creation/worktree-display-name'

export function ensurePathWithinWorkspace(targetPath: string, workspaceDir: string): string {
  const resolvedWorkspaceDir = resolve(workspaceDir)
  const resolvedTargetPath = resolve(targetPath)
  const rel = relative(resolvedWorkspaceDir, resolvedTargetPath)

  if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) {
    throw new Error(invalidWorktreePathMessage(workspaceDir))
  }

  return resolvedTargetPath
}

/** A Windows path saved for a Linux or macOS host fails every create, so say which settings to change. */
function invalidWorktreePathMessage(workspaceDir: string): string {
  return process.platform !== 'win32' && /^(?:\\\\|[A-Za-z]:[\\/])/.test(workspaceDir)
    ? `New worktrees are set to go to ${workspaceDir}, which is a Windows path. Change Worktree location in the project's settings, or Workspace directory in General settings.`
    : 'Invalid worktree path'
}

/** Keep WSL worktrees on the distro filesystem to avoid cross-filesystem I/O and Windows-shell startup. */
export function computeWorktreePath(
  sanitizedName: string,
  repoPath: string,
  settings: WorktreeLayoutSettings,
  workspaceRoot?: string
): string {
  return computeWorktreePathFromWorkspaceRoot(
    sanitizedName,
    repoPath,
    workspaceRoot ?? computeWorkspaceRoot(repoPath, settings),
    resolveWorktreeLayoutMode(settings),
    settings.projectFolderName
  )
}

function computeWorktreePathFromWorkspaceRoot(
  sanitizedName: string,
  repoPath: string,
  workspaceRoot: string,
  layoutMode: WorktreeLayoutMode,
  containerName?: string
): string {
  const pathOps = getRuntimePathOps(repoPath, workspaceRoot)
  // fork-comment-ok: fork-only placement rule; the why must sit above the code a sync rewrites.
  // Why: only repo-nested adds a segment below the root. project-folder already folded its
  // per-project container into the root, so its worktrees join directly — the flat expression.
  if (layoutMode === 'repo-nested') {
    const repoName = containerName ?? pathOps.basename(repoPath).replace(/\.git$/, '')
    return pathOps.join(workspaceRoot, repoName, sanitizedName)
  }
  return pathOps.join(workspaceRoot, sanitizedName)
}

/** Resolve WSL home asynchronously so a stopped distro cannot block main. */
export async function computeWorktreePathAsync(
  sanitizedName: string,
  repoPath: string,
  settings: WorktreeLayoutSettings,
  readHome: (distro: string) => Promise<string | null> = getWslHomeAsync
): Promise<string> {
  return computeWorktreePathFromWorkspaceRoot(
    sanitizedName,
    repoPath,
    await computeWorkspaceRootAsync(repoPath, settings, readHome),
    resolveWorktreeLayoutMode(settings),
    settings.projectFolderName
  )
}

/** Async WSL home probes avoid blocking main; synchronous callers retain the matching resolver below. */
export async function computeWorkspaceRootAsync(
  repoPath: string,
  settings: WorkspaceRootSettings,
  readHome: (distro: string) => Promise<string | null> = getWslHomeAsync
): Promise<string> {
  const distro = mirrorDistroForWorkspaceRoot(repoPath, settings)
  return projectContainerRoot(
    workspaceRootForMirrorHome(
      repoPath,
      settings.workspaceDir,
      distro ? await readHome(distro) : null
    ),
    repoPath,
    settings
  )
}

/**
 * For authorization: never waits more than `deadlineMs` for a WSL home. Past it the root falls back
 * as if the home were unknown, while the probe keeps running and fills the cache for later checks.
 */
export async function computeWorkspaceRootWithin(
  repoPath: string,
  settings: WorkspaceRootSettings,
  deadlineMs: number,
  // Injected by main so this shared module stays free of main-only gate imports.
  readHome: (distro: string) => Promise<string | null> = getWslHomeAsync,
  onDeadline?: () => void
): Promise<string> {
  const distro = mirrorDistroForWorkspaceRoot(repoPath, settings)
  const deadlineToken = Symbol('deadline')
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<typeof deadlineToken>((resolve) => {
    timer = setTimeout(() => resolve(deadlineToken), deadlineMs)
  })
  try {
    const resolvedHome = distro ? await Promise.race([readHome(distro), deadline]) : null
    let home: string | null
    if (resolvedHome === deadlineToken) {
      onDeadline?.()
      home = null
    } else {
      home = resolvedHome
    }
    return projectContainerRoot(
      workspaceRootForMirrorHome(repoPath, settings.workspaceDir, home),
      repoPath,
      settings
    )
  } finally {
    clearTimeout(timer)
  }
}

export function computeWorkspaceRoot(repoPath: string, settings: WorkspaceRootSettings): string {
  const distro = mirrorDistroForWorkspaceRoot(repoPath, settings)
  return projectContainerRoot(
    workspaceRootForMirrorHome(repoPath, settings.workspaceDir, distro ? getWslHome(distro) : null),
    repoPath,
    settings
  )
}

/** Whether the workspace root mirrors into a WSL home, which only a wsl.exe probe can resolve. */
export function workspaceRootMirrorsIntoWsl(
  repoPath: string,
  settings: { workspaceDir: string; wslMirrorDistro?: string }
): boolean {
  return mirrorDistroForWorkspaceRoot(repoPath, settings) !== undefined
}

function mirrorDistroForWorkspaceRoot(
  repoPath: string,
  settings: { workspaceDir: string; wslMirrorDistro?: string }
): string | undefined {
  const distro = resolveMirrorDistro(repoPath, settings)
  return distro && shouldMirrorWorkspaceDirInsideWsl(repoPath, settings.workspaceDir)
    ? distro
    : undefined
}

function workspaceRootForMirrorHome(
  repoPath: string,
  workspaceDir: string,
  wslHome: string | null
): string {
  // Desktop absolute roots must mirror into WSL; repo-relative roots already resolve inside the distro.
  return wslHome
    ? win32.join(wslHome, 'orca', 'workspaces')
    : resolveWorkspaceDirForRepo(repoPath, workspaceDir)
}

export function computeRemoteWorktreePath(
  sanitizedName: string,
  repoPath: string,
  settings: WorktreeLayoutSettings,
  options: { useConfiguredAbsolutePath?: boolean } = {}
): string {
  if (
    options.useConfiguredAbsolutePath ||
    isWorkspaceDirRelativeToRepo(repoPath, settings.workspaceDir)
  ) {
    return computeWorktreePath(sanitizedName, repoPath, settings)
  }
  // Desktop absolute roots cannot apply to SSH hosts; qualify sibling paths per repo.
  const pathOps = getRuntimePathOps(repoPath, repoPath)
  const repoName = pathOps.basename(repoPath).replace(/\.git$/, '')
  return pathOps.join(repoPath, '..', `${repoName}-${sanitizedName}`)
}

export function getWorktreePathSettings(
  repo: WorktreeBasePathRepo,
  settings: WorktreeLayoutSettings,
  wslMirrorDistro?: string
): WorktreePathSettings {
  const worktreeLayoutMode = resolveWorktreeLayoutMode(settings)
  const basePath = getEffectiveWorktreeBasePath(repo, settings)
  return {
    nestWorkspaces: settings.nestWorkspaces,
    workspaceDir: basePath,
    worktreeLayoutMode,
    ...(isProjectFolderLayout(worktreeLayoutMode)
      ? {
          // Why the on-disk leaf when one exists: a container spelled `Orca` over a folder spelled
          // `orca` gives git two paths for one worktree, and every worktree id is that path.
          // Why not with a WSL mirror: that container lives under the distro's home, so the desktop
          // base's spelling says nothing about it — and ext4 is case-sensitive.
          projectFolderName: wslMirrorDistro
            ? resolveProjectFolderName(repo)
            : adoptExistingDirectoryName(basePath, resolveProjectFolderName(repo)),
          // Why a relative root counts as repo-scoped: it resolves against this repo's own path,
          // so it is this project's folder in effect. Treating only `worktreeBasePath` as
          // repo-scoped made `workspaceDir: '..'` nest a folder inside the container it already
          // had — and flag the repo for a relocation that would nest it again.
          projectFolderBaseIsRepoScoped:
            hasRepoWorktreeBasePath(repo) ||
            isWorkspaceDirRelativeToRepo(repo.path, settings.workspaceDir)
        }
      : worktreeLayoutMode === 'repo-nested'
        ? {
            // fork-comment-ok: a nested checkout's own leaf is the branch, so its container is the parent.
            projectFolderName: resolveNestedRepoContainerName(repo)
          }
        : {}),
    // Why pass it through rather than resolve here: placement has to agree
    // across create, allowed-roots and watch-targets, so the distro is
    // resolved once by the caller that owns the store and threaded down.
    ...(wslMirrorDistro ? { wslMirrorDistro } : {})
  }
}

export function getWorktreeCreationLayout(
  repo: WorktreeBasePathRepo,
  settings: WorktreeLayoutSettings
): OrcaWorkspaceLayout {
  const worktreeLayoutMode = resolveWorktreeLayoutMode(settings)
  return {
    path: getEffectiveWorktreeBasePath(repo, settings),
    nestWorkspaces: layoutModeNestsWorkspaces(worktreeLayoutMode),
    worktreeLayoutMode
  }
}

export function hasRepoWorktreeBasePath(repo: Pick<Repo, 'worktreeBasePath'>): boolean {
  return getRepoWorktreeBasePath(repo) !== undefined
}

function resolveWorkspaceDirForRepo(repoPath: string, workspaceDir: string): string {
  const pathOps = getRuntimePathOps(repoPath, workspaceDir)
  return pathOps.isAbsolute(workspaceDir)
    ? pathOps.normalize(workspaceDir)
    : resolveRuntimePath(repoPath, workspaceDir)
}

function isWorkspaceDirRelativeToRepo(repoPath: string, workspaceDir: string): boolean {
  return !getRuntimePathOps(repoPath, workspaceDir).isAbsolute(workspaceDir)
}

function getEffectiveWorktreeBasePath(
  repo: WorktreeBasePathRepo,
  settings: Pick<GlobalSettings, 'workspaceDir'>
): string {
  const basePath = getRepoWorktreeBasePath(repo)
  if (basePath === undefined) {
    return settings.workspaceDir
  }
  return resolveWslRepoWorktreeBasePath(repo.path, basePath)
}

function getRepoWorktreeBasePath(repo: Pick<Repo, 'worktreeBasePath'>): string | undefined {
  const trimmed = repo.worktreeBasePath?.trim()
  return trimmed || undefined
}

/** Prefer WSL filesystem for WSL-owned repos or Windows-drive repos executed by WSL Git, avoiding slow 9p stats. */
function resolveMirrorDistro(
  repoPath: string,
  settings: { wslMirrorDistro?: string }
): string | undefined {
  const wsl = parseWslPath(repoPath)
  if (wsl) {
    return wsl.distro
  }
  return isWindowsAbsolutePathLike(repoPath) ? settings.wslMirrorDistro : undefined
}

function shouldMirrorWorkspaceDirInsideWsl(repoPath: string, workspaceDir: string): boolean {
  if (isWorkspaceDirRelativeToRepo(repoPath, workspaceDir)) {
    return false
  }
  return !isWslUncPath(workspaceDir)
}

export { parseWorktreeId } from '../../../shared/worktree/id'
export {
  formatWorktreeRemovalError,
  isOrphanCompatiblePreflightError,
  isOrphanedWorktreeError,
  isWindowsLongPathWorktreeRemovalError
} from '../../ipc/worktree-removal-errors'

import { constants as fsConstants } from 'node:fs'
import { access, copyFile, readdir, realpath, rename, rmdir, stat, unlink } from 'node:fs/promises'
import path from 'node:path'
import { getAppEnvironment } from '../../../shared/app-lifecycle/app-environment'
import type { GlobalSettings } from '../../../shared/settings/global-settings-types'
import type { FloatingTerminalCwdRequest } from '../../../shared/ui-chrome/ui-chrome-types'
import { ensureFloatingWorkspaceLaunchDirectory } from '../../floating-workspace-launch-directory'
import { authorizeExternalPath } from '../../filesystem/access/filesystem-auth'
import {
  blockedWslDistroForPath,
  runAsWslUserAct,
  wslDistroForPath
} from '../../wsl/filesystem/wsl-unc-access-gate'
import { isWslDistroKnownUnregistered } from '../../wsl/discovery/wsl-distro-registration-check'
import { FLOATING_TERMINAL_WORKTREE_ID } from '#shared/workspace/identity/floating-workspace-id'
import type { Store } from '../../persistence/loading-store/store'
import { resolveFloatingWorkspacePath } from '../../persistence/restoring-sessions/floating-workspace-normalization'

type FloatingTerminalSettings = Pick<GlobalSettings, 'floatingTerminalTrustedCwds'>
type FloatingWorkspaceSettings = FloatingTerminalSettings &
  Partial<Pick<GlobalSettings, 'floatingTerminalCwd'>>

/** Pre-folder builds kept floating markdown notes beside the rest of the app data. */
const LEGACY_FLOATING_NOTES_DIRNAME = 'floating-workspace'

function resolveFloatingWorkspaceInput(input: string): string {
  // Headless runtime uses this path resolver without an Electron app.
  return resolveFloatingWorkspacePath(input, getAppEnvironment().getPath('home'))
}

async function canonicalizeAccessibleDirectory(dirPath: string): Promise<string | null> {
  try {
    const dirStats = await stat(dirPath)
    if (!dirStats.isDirectory()) {
      return null
    }
    await access(dirPath, fsConstants.R_OK | fsConstants.X_OK)
    return path.resolve(await realpath(dirPath))
  } catch {
    return null
  }
}

function getTrustedFloatingWorkspaceDirectories(settings: FloatingTerminalSettings): Set<string> {
  return new Set(
    (settings.floatingTerminalTrustedCwds ?? [])
      .map((trustedPath) => trustedPath.trim())
      .filter((trustedPath) => trustedPath.length > 0)
      .map(resolveFloatingWorkspaceInput)
  )
}

function isTrustedFloatingWorkspaceDirectory(
  canonicalDirPath: string,
  settings: FloatingTerminalSettings
): boolean {
  return getTrustedFloatingWorkspaceDirectories(settings).has(path.resolve(canonicalDirPath))
}

/** Default folder for floating Markdown documents. */
export function getDefaultFloatingWorkspacePath(): string {
  // Why the environment port: the headless runtime resolves this too, and it has no Electron app.
  return path.join(getAppEnvironment().getPath('userData'), LEGACY_FLOATING_NOTES_DIRNAME)
}

type ResolvedHome = { home: string; real: string }

let resolvedHomeCache: ResolvedHome | null = null

/** Home as spelled and as resolved through any link (e.g. /home -> /var/home), resolved once per home. */
async function resolvedHome(): Promise<ResolvedHome> {
  const home = path.resolve(getAppEnvironment().getPath('home'))
  if (resolvedHomeCache?.home !== home) {
    let real = home
    try {
      real = path.resolve(await realpath(home))
    } catch {
      // An unreadable home keeps its spelled path.
    }
    resolvedHomeCache = { home, real }
  }
  return resolvedHomeCache
}

/** A folder above home (such as `/`) was never what trusting a cwd meant; home itself, trusted explicitly, is. */
function isAboveHomeDirectory(dir: string, { home: spelled, real }: ResolvedHome): boolean {
  const fold = (value: string): string =>
    process.platform === 'linux' ? value : value.toLowerCase()
  return [spelled, real].some((home) => {
    const rel = path.relative(fold(dir), fold(home))
    return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
  })
}

/** Roots the floating workspace owns for file access; an untrusted cwd, or one above home, adds none. */
export async function getFloatingWorkspaceFileRoots(store: {
  getSettings(): FloatingWorkspaceSettings
}): Promise<{
  extraRoots: string[]
  exactRoots: string[]
}> {
  // Read settings before awaiting so the roots match the settings at call time.
  const settings = store.getSettings()
  const configuredPath =
    typeof settings.floatingTerminalCwd === 'string' ? settings.floatingTerminalCwd.trim() : ''
  const extraRoots = [getDefaultFloatingWorkspacePath()]
  if (!configuredPath) {
    return { extraRoots, exactRoots: [] }
  }
  const home = await resolvedHome()
  // Canonical home: trust entries are canonical, so `~` must expand to the spelling they store.
  const cwd = resolveFloatingWorkspacePath(configuredPath, home.real)
  return {
    extraRoots,
    // Exact: trusted entries are canonical, so a trusted cwd later replaced by a link fails closed.
    exactRoots:
      isTrustedFloatingWorkspaceDirectory(cwd, settings) && !isAboveHomeDirectory(cwd, home)
        ? [cwd]
        : []
  }
}

/**
 * The Floating Workspace folder (`~/.orca-np/floating-workspace`): where its terminals and agents
 * start by default, and where its markdown notes always live (even when the start directory is
 * pointed elsewhere). Created and authorized on first use.
 *
 * Why not `~`: floating terminals and agents must not inherit a project — or the whole home
 * directory — as their working directory, and agent CLIs read `AGENTS.md` from the cwd, so the
 * folder is where floating-workspace instructions live.
 */
export async function ensureFloatingWorkspaceDirectory(): Promise<string> {
  const cwd = await ensureFloatingWorkspaceLaunchDirectory(getAppEnvironment().getPath('home'))
  // Why: the folder is app-created, so file access in it (notes included) is always allowed.
  authorizeExternalPath(cwd)
  await moveLegacyFloatingNotes(cwd)
  return cwd
}

/**
 * Moves notes out of the app-data directory older builds used, so the floating workspace folder is
 * the only place floating notes live.
 *
 * Why a move rather than a second lookup root: leaving copies behind would silently split the
 * user's notes across two directories. Anything that cannot move — a name already taken at the
 * destination, or an entry that is neither renamable nor copyable — stays put instead of being
 * overwritten or deleted.
 */
async function moveLegacyFloatingNotes(destination: string): Promise<void> {
  const legacy = path.join(getAppEnvironment().getPath('userData'), LEGACY_FLOATING_NOTES_DIRNAME)
  if (path.resolve(legacy) === path.resolve(destination)) {
    return
  }
  const entries = await readdir(legacy).catch(() => null)
  if (!entries || entries.length === 0) {
    return
  }
  let moved = 0
  for (const entry of entries) {
    if (await moveLegacyFloatingNote(path.join(legacy, entry), path.join(destination, entry))) {
      moved += 1
    }
  }
  if (moved < entries.length) {
    // Why: leftovers mean the legacy folder is not ours to remove, and a later launch retries.
    return
  }
  // Why rmdir: it removes only our still-empty directory, so a note left behind keeps it around.
  await rmdir(legacy).catch(() => undefined)
}

async function moveLegacyFloatingNote(from: string, to: string): Promise<boolean> {
  // Why: rename() replaces an existing destination on POSIX, and a note the user already has in
  // the floating workspace folder is newer than the legacy copy.
  if (await pathExists(to)) {
    return false
  }
  try {
    await rename(from, to)
    return true
  } catch {
    // Why not bail: this also fires across filesystems, which the copy below can still handle.
  }
  try {
    await copyFile(from, to, fsConstants.COPYFILE_EXCL)
  } catch {
    return false
  }
  // Why best-effort: the note is already at the destination, so a leftover source only wastes space.
  await unlink(from).catch(() => undefined)
  return true
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await stat(target)
    return true
  } catch {
    return false
  }
}

/**
 * The folder, or null when it is gone. Restores ask too: a stopped distro's folder is taken as saved,
 * and only a user's start may start the distro to look. An uninstalled distro's folder is gone.
 */
async function canonicalFloatingDirectory(cwd: string, userAct: boolean): Promise<string | null> {
  const blocked = await blockedWslDistroForPath(cwd)
  if (!blocked) {
    return canonicalizeAccessibleDirectory(cwd)
  }
  if (blocked.state === 'offline') {
    return cwd
  }
  if (await isWslDistroKnownUnregistered(blocked.distro)) {
    return null
  }
  return userAct ? runAsWslUserAct(blocked.distro, () => canonicalizeAccessibleDirectory(cwd)) : cwd
}

export async function resolveFloatingTerminalCwd(
  store: { getSettings: () => FloatingTerminalSettings },
  args?: FloatingTerminalCwdRequest,
  { userAct = false }: { userAct?: boolean } = {}
): Promise<string> {
  const configuredPath = typeof args?.path === 'string' ? args.path.trim() : ''
  if (!configuredPath) {
    return ensureFloatingWorkspaceDirectory()
  }

  const cwd = resolveFloatingWorkspaceInput(configuredPath)
  const canonicalCwd = await canonicalFloatingDirectory(cwd, userAct)
  if (!canonicalCwd) {
    return ensureFloatingWorkspaceDirectory()
  }

  // Only picker-approved directories may become terminal cwd.
  if (isTrustedFloatingWorkspaceDirectory(canonicalCwd, store.getSettings())) {
    // Why: picker-approved directories are persisted as explicit grants, so a
    // restart can restore file creation access without trusting arbitrary text.
    authorizeExternalPath(canonicalCwd)
    return canonicalCwd
  }

  return args?.requireTrusted === true ? ensureFloatingWorkspaceDirectory() : cwd
}

/**
 * The floating folder a new terminal starts in. One saved in a distro was handed out unchecked while
 * that distro was stopped, so it is checked here, where the terminal starts the distro anyway.
 */
export async function checkedFloatingTerminalStartCwd(
  settings: FloatingWorkspaceSettings,
  cwd: string,
  userAct: boolean
): Promise<string> {
  const configuredPath = settings.floatingTerminalCwd?.trim()
  if (
    !configuredPath ||
    !wslDistroForPath(cwd) ||
    resolveFloatingWorkspaceInput(configuredPath) !== cwd
  ) {
    return cwd
  }
  return resolveFloatingTerminalCwd(
    { getSettings: () => settings },
    { path: configuredPath },
    { userAct }
  )
}

/**
 * The folder a floating create asks for. The window sends the saved floating folder, which may be
 * unchecked; the create's own scope was checked just now, so it stands in for it.
 */
export function floatingCreateCwd(
  store: { getSettings(): FloatingWorkspaceSettings } | null | undefined,
  workspace: { id: string; path: string },
  cwd: string | undefined
): string | undefined {
  if (!store || !cwd || workspace.id !== FLOATING_TERMINAL_WORKTREE_ID) {
    return cwd
  }
  const configuredPath = store.getSettings().floatingTerminalCwd?.trim()
  return configuredPath && resolveFloatingWorkspaceInput(configuredPath) === cwd
    ? workspace.path
    : cwd
}

export async function grantFloatingWorkspaceDirectory(
  store: Store,
  dirPath: string
): Promise<void> {
  const resolvedDir = resolveFloatingWorkspaceInput(dirPath)
  const canonicalDir = await canonicalizeAccessibleDirectory(resolvedDir)
  if (!canonicalDir) {
    return
  }
  authorizeExternalPath(canonicalDir)
  // Why spelling only for existing entries: re-resolving them would re-point a trusted folder since swapped for a link.
  const trustedDirectories = getTrustedFloatingWorkspaceDirectories(store.getSettings())
  trustedDirectories.add(canonicalDir)
  store.updateSettings({
    floatingTerminalTrustedCwds: [...trustedDirectories]
  })
}

export async function trustFloatingWorkspaceDirectory(
  store: Pick<Store, 'getSettings' | 'updateSettings'>,
  dirPath: string
): Promise<void> {
  const resolvedDir = resolveFloatingWorkspaceInput(dirPath)
  const canonicalDir = await canonicalizeAccessibleDirectory(resolvedDir)
  if (!canonicalDir) {
    return
  }
  // Why spelling only for existing entries: re-resolving them would re-point a trusted folder since swapped for a link.
  const trustedDirectories = getTrustedFloatingWorkspaceDirectories(store.getSettings())
  trustedDirectories.add(canonicalDir)
  store.updateSettings({
    floatingTerminalTrustedCwds: [...trustedDirectories]
  })
}

export async function sanitizeFloatingWorkspaceDirectorySetting(
  store: Pick<Store, 'getSettings'>,
  dirPath: string
): Promise<string> {
  const trimmed = dirPath.trim()
  if (!trimmed) {
    return ''
  }
  const resolvedDir = resolveFloatingWorkspaceInput(trimmed)
  const canonicalDir = await canonicalizeAccessibleDirectory(resolvedDir)
  if (!canonicalDir || !isTrustedFloatingWorkspaceDirectory(canonicalDir, store.getSettings())) {
    return ''
  }
  return canonicalDir
}

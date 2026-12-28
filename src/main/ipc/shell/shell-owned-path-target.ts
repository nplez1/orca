import { realpath } from 'node:fs/promises'
import type { Stats } from 'node:fs'
import { extname, isAbsolute, normalize, posix, win32 } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseRoutableExecutionHostId } from '../../../shared/execution-host/execution-host'
import { statWithoutArchiveLock } from '../../filesystem/asar-transparent-fs'
import type { ShellOpenLocalPathFailureReason } from '../../../shared/shell/opening/shell-open-types'
import { resolveWindowsPathAccess } from '../../windows/windows-path-access-host'
import { wslMountedDrivePath } from '../../wsl/filesystem/wsl-mounted-drive-path'
import {
  isDeviceNamespacePath,
  isNetworkSharePath
} from '../../filesystem/access/automatic-load-path-text'
import { isPermittedShellNetworkPath, type ShellCorePort } from './shell-core-port'

export async function pathExists(pathValue: string): Promise<boolean> {
  try {
    await statWithoutArchiveLock(pathValue)
    return true
  } catch {
    return false
  }
}

export async function validateLocalPathTarget(
  pathValue: string,
  // Injectable path rules allow checking Windows-only WSL UNC paths.
  pathApi: { normalize: (path: string) => string; isAbsolute: (path: string) => boolean },
  core: Pick<ShellCorePort, 'permitNetworkPaths'>
): Promise<{ ok: true; path: string } | { ok: false; reason: 'not-absolute' | 'not-found' }> {
  const target = await statLocalTarget(pathValue, pathApi, core)
  return target.ok ? { ok: true, path: target.path } : target
}

async function statLocalTarget(
  pathValue: string,
  pathApi: { normalize: (path: string) => string; isAbsolute: (path: string) => boolean },
  core: Pick<ShellCorePort, 'permitNetworkPaths'>
): Promise<
  { ok: true; path: string; stats: Stats } | { ok: false; reason: 'not-absolute' | 'not-found' }
> {
  const normalizedPath = pathApi.normalize(pathValue)
  if (!pathApi.isAbsolute(normalizedPath)) {
    return { ok: false, reason: 'not-absolute' }
  }
  if (!(await isPermittedShellNetworkPath(normalizedPath, core))) {
    return { ok: false, reason: 'not-found' }
  }
  return statWithoutArchiveLock(normalizedPath).then(
    (stats) => ({ ok: true as const, path: normalizedPath, stats }),
    () => ({ ok: false as const, reason: 'not-found' as const })
  )
}

/**
 * Extensions a default-app launch hands to an interpreter or a package loader rather than to an
 * application that opens a document: `.command`/`.tool`/`.terminal` run in Terminal on macOS,
 * bundles (`.app`, `.workflow`) launch through LaunchServices, and the Windows kinds are launchers
 * or script hosts too.
 *
 * Why a deny list rather than an allow list of documents: a deny list cannot break the media,
 * PDF and archive previews that legitimately use "open with the default app", and these kinds have
 * no other meaning than "execute this".
 */
const EXECUTABLE_LAUNCH_EXTENSIONS = new Set([
  '.app',
  '.application',
  '.appref-ms',
  '.bat',
  '.chm',
  '.cmd',
  '.cpl',
  '.com',
  '.command',
  '.desktop',
  '.exe',
  '.fileloc',
  '.hta',
  '.inetloc',
  '.jar',
  '.lnk',
  '.msc',
  '.msi',
  '.msp',
  '.pif',
  '.prefpane',
  '.ps1',
  '.reg',
  '.scf',
  '.scr',
  '.terminal',
  '.tool',
  '.url',
  '.vbs',
  '.webloc',
  '.workflow',
  '.wsh',
  '.wsf'
])
/** Kinds Windows alone runs through a script host; refusing them elsewhere would only break editors. */
const WINDOWS_SCRIPT_EXTENSIONS = new Set(['.js', '.jse', '.vbe'])

/**
 * The extension a launch would act on.
 *
 * Why strip trailing dots and spaces first: Win32 removes them when it opens the file, so
 * `evil.exe.` runs `evil.exe` while `extname` reports `.` alone.
 */
function launchExtension(path: string): string {
  return extname(path.replace(/[.\s]+$/, '')).toLowerCase()
}

export type DefaultAppOpenTarget =
  | { ok: true; path: string }
  | { ok: false; reason: 'not-absolute' | 'not-found' | 'executable-target' }

const DENY_NETWORK_PATHS: Pick<ShellCorePort, 'permitNetworkPaths'> = {
  permitNetworkPaths: async (paths) => paths.map(() => false)
}

/**
 * Target for `shell.openPath`, which is an execute request on macOS and Windows.
 *
 * The path arrives from markdown links and from terminal output inside a workspace, so it is
 * untrusted by construction: a cloned repo can carry a README pointing at `./docs/guide.command`,
 * Git preserves the executable bit, and a clone adds no quarantine flag to make Gatekeeper ask.
 * Absolute-and-exists is therefore not enough here — the file type is part of the check.
 */
export async function resolveDefaultAppOpenTarget(
  pathValue: string,
  core: Pick<ShellCorePort, 'permitNetworkPaths'> = DENY_NETWORK_PATHS
): Promise<DefaultAppOpenTarget> {
  const target = await statLocalTarget(pathValue, { normalize, isAbsolute }, core)
  if (target.ok === false) {
    return target
  }
  // Why resolve the link: `stat` already follows it, so the type has to be read from the file it
  // describes. `docs/guide -> ../Payload.app` is a bundle launch with no extension of its own.
  const realPath = await realpath(target.path).catch(() => target.path)
  if (isExecutableOpenTarget(realPath, target.stats)) {
    return { ok: false, reason: 'executable-target' }
  }
  return { ok: true, path: target.path }
}

function isExecutableOpenTarget(path: string, stats: Stats): boolean {
  const extension = launchExtension(path)
  // A bundle is a directory, so the extension decides before `isFile` is consulted.
  if (EXECUTABLE_LAUNCH_EXTENSIONS.has(extension)) {
    return true
  }
  if (process.platform === 'win32' && WINDOWS_SCRIPT_EXTENSIONS.has(extension)) {
    return true
  }
  // Windows synthesizes mode bits, so the executable bit there is not evidence about the file.
  return process.platform !== 'win32' && stats.isFile() && (stats.mode & 0o111) !== 0
}

// Route by path owner, never the focused server; missing ownership must fail.
export function isLocallyOwned(ownerHostId: unknown): boolean {
  return (
    typeof ownerHostId === 'string' && parseRoutableExecutionHostId(ownerHostId)?.kind === 'local'
  )
}

/**
 * Resolve local paths or WSL-owner paths; refuse other owners. A WSL file on a mounted Windows drive
 * gets its drive path, since Windows can deny it through the share; `sharePath` is then its share form.
 */
export async function resolveOwnedPathTarget(
  pathValue: string,
  ownerHostId: unknown,
  core: Pick<ShellCorePort, 'permitNetworkPaths'>,
  drivePathOf = wslMountedDrivePath
): Promise<
  | { ok: true; path: string; sharePath?: string }
  | { ok: false; reason: ShellOpenLocalPathFailureReason }
> {
  if (isLocallyOwned(ownerHostId)) {
    return validateLocalPathTarget(pathValue, { normalize, isAbsolute }, core)
  }
  const access = await resolveWindowsPathAccess(ownerHostId)
  if (!access) {
    return { ok: false, reason: 'remote-runtime-unsupported' }
  }
  const sharePath = access.toWindows(pathValue)
  if (!sharePath) {
    return { ok: false, reason: 'not-absolute' }
  }
  const drivePath = await drivePathOf(posix.normalize(pathValue), access.wslDistro)
  const drive = drivePath ? await validateLocalPathTarget(drivePath, win32, core) : null
  return drive?.ok ? { ...drive, sharePath } : validateLocalPathTarget(sharePath, win32, core)
}

/** The path of a `file:` URI on this computer; null for other schemes and remote hosts. */
export function localFileUriPath(rawUri: string): string | null {
  let parsed: URL
  try {
    parsed = new URL(rawUri)
  } catch {
    return null
  }
  if (parsed.protocol !== 'file:' || (parsed.hostname && parsed.hostname !== 'localhost')) {
    return null
  }
  try {
    const filePath = fileURLToPath(parsed)
    // Four-slash URIs like `file:////host/share` have an empty URL hostname yet resolve to a UNC share.
    if (isDeviceNamespacePath(filePath) || isNetworkSharePath(filePath)) {
      return null
    }
    return filePath
  } catch {
    return null
  }
}

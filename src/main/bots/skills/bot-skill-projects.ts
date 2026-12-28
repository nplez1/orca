// The projects a bot links for skills: which skills each has, read on this host, and the bot's one
// skill-only folder its chats load them from.
import { open, realpath } from 'node:fs/promises'
import { basename, join, sep } from 'node:path'
import type { Bot } from '#shared/bot-types'
import type { BotSkillProjectView } from '#shared/bots/skills/bot-skill-projects'
import type { Repo } from '#shared/repository/repo-types'
import {
  getRepoExecutionHostId,
  LOCAL_EXECUTION_HOST_ID
} from '#shared/execution-host/execution-host'
import type { LinkedSkillListing, LinkedSkills } from '../../native-chat/native-chat-skill-roots'
import { syncSkillLinks } from './bot-skill-links'
import type { OfflineSkillProject } from './bot-offline-skills-note'
import {
  SKILL_FOLDERS,
  scanSkillsFolder,
  type ScannedProject,
  type ScannedSkill
} from '../bot-skill-folder-scan'
import { scanOwnSkills, scanSkillRoots } from '../bot-skill-roots'
import { getProfileUserDataPath } from '../../orca-profiles/profile-storage-paths'
import { retireAtRestCommandContext } from '../../native-chat/agent-session-wire/options/at-rest-command-context'
import { isDefinitiveAbsence } from '#shared/errors/definitive-filesystem-absence'
import {
  blockedWslDistroForPath,
  type BlockedWslDistro
} from '../../wsl/filesystem/wsl-path-blocked-distro'
import { folderWorkspaceKey } from '#shared/workspace/identity/workspace-scope'

export { linkedSkillKeys, resolveSkillRoot } from '../bot-skill-roots'
export {
  admittedSkill,
  scanSkillsFolder,
  type ScannedProject,
  type ScannedSkill
} from '../bot-skill-folder-scan'

const MAX_SKILL_FILE_BYTES = 256 * 1024

/** A file's text, up to the cap; null when it can't be read. */
export async function readCapped(path: string, onUnreadable?: () => void): Promise<string | null> {
  try {
    const file = await open(path, 'r')
    try {
      const buffer = Buffer.alloc(Math.min((await file.stat()).size, MAX_SKILL_FILE_BYTES))
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0)
      return buffer.toString('utf8', 0, bytesRead)
    } finally {
      await file.close()
    }
  } catch (error) {
    if (!isDefinitiveAbsence(error)) {
      onUnreadable?.()
    }
    return null
  }
}

/** The project's skills from .agents/skills, else .claude/skills; null when it has none. */
export async function scanSkillProject(
  repoPath: string,
  signal?: AbortSignal
): Promise<ScannedProject | null> {
  // Why: Claude repeats each claude.ai account's skills in .claude/skills/synced/<account>/, so they'd
  // link as pdf, pdf-2... Matched by real path, so every link into that folder is skipped too.
  const synced = await realpath(join(repoPath, '.claude', 'skills', 'synced')).catch(() => null)
  const syncedDir = synced && synced + sep
  for (const folder of SKILL_FOLDERS) {
    const skillsDir = join(repoPath, folder, 'skills')
    const skills = (await scanSkillsFolder(skillsDir, signal)).filter(
      (skill) => !syncedDir || !skill.folder.startsWith(syncedDir)
    )
    if (skills.length > 0) {
      return { skillsDir, skills }
    }
  }
  return null
}

const safeName = (name: string): string => name.replace(/[^A-Za-z0-9._-]+/g, '-') || 'project'

/** A bot's one linked-skills folder, outside its home: every chat of the bot loads it at launch. */
export function botLinkedSkillsFolder(botId: string): string {
  return join(getProfileUserDataPath(), 'bot-linked-skills', safeName(botId))
}

/** Each skills folder's link name for every skill, unique across the bot's projects even where
 *  the filesystem ignores case (macOS, Windows), so `deploy` and `Deploy` both get a link. */
function skillLinks(skills: readonly ScannedSkill[]): Map<string, string> {
  const links = new Map<string, string>()
  const taken = new Set<string>()
  for (const skill of skills) {
    const base = safeName(basename(skill.folder))
    let link = base
    for (let n = 2; taken.has(link.toLowerCase()); n += 1) {
      link = `${base}-${n}`
    }
    taken.add(link.toLowerCase())
    links.set(link, skill.folder)
  }
  return links
}

const syncing = new Map<string, Promise<unknown>>()

/** One scan-and-sync per folder at a time, in call order, so an older scan never lands over a
 *  newer one's links. */
function serialized<T>(folder: string, run: () => Promise<T>): Promise<T> {
  const next = (syncing.get(folder) ?? Promise.resolve()).catch(() => {}).then(run)
  syncing.set(folder, next)
  return next.finally(() => {
    if (syncing.get(folder) === next) {
      syncing.delete(folder)
    }
  })
}

function withoutRepeatedSkills<
  T extends { name: string; skills: readonly ScannedSkill[]; kind?: 'project' | 'folder' | 'own' }
>(entries: readonly T[]): T[] {
  const seen = new Set<string>()
  const named = new Set<string>()
  return entries.map((entry) => {
    const skills = entry.skills.filter((skill) => {
      const fresh = !seen.has(skill.folder) && !named.has(skill.name)
      seen.add(skill.folder)
      named.add(skill.name)
      return fresh
    })
    return { ...entry, skills }
  })
}

function isLocalRepo(repo: Repo): boolean {
  return getRepoExecutionHostId(repo) === LOCAL_EXECUTION_HOST_ID
}

/** These linked projects that are on this host, the only ones a bot loads skills from. */
export function localSkillProjects(ids: readonly string[], repos: readonly Repo[]): Repo[] {
  return ids.flatMap((id) => {
    const repo = repos.find((entry) => entry.id === id)
    return repo && isLocalRepo(repo) ? [repo] : []
  })
}

/** Rejects while linked projects are unread because reading them would start their WSL distro. */
export function assertLinkedSkillsRead(unread: readonly string[]): void {
  if (unread.length > 0) {
    throw new Error('linked project skills are unread while their WSL distro is not running')
  }
}

/** These linked projects on this host that have skills, scanned in place; `unread` ones wait for
 *  their distro. An `offline` bridge project never waits: it has no skills to load any more. */
async function scanLinkedProjects(
  ids: readonly string[],
  repos: readonly Repo[],
  disabledSkills?: ReadonlySet<string>
): Promise<{
  projects: { repo: Repo; skills: ScannedSkill[] }[]
  unread: string[]
  offline: OfflineSkillProject[]
}> {
  const unread: string[] = []
  const offline: OfflineSkillProject[] = []
  const scanned = await Promise.all(
    localSkillProjects(ids, repos).map(async (repo) => {
      const blocked = await blockedWslDistroForPath(repo.path)
      if (blocked) {
        if (blocked.state === 'offline') {
          offline.push({ id: repo.id, name: repo.displayName, drive: blocked.drive === true })
        } else {
          unread.push(repo.id)
        }
        return []
      }
      const project = await scanSkillProject(repo.path)
      if (!project) {
        return []
      }
      const skills =
        disabledSkills && disabledSkills.size > 0
          ? project.skills.filter((skill) => !disabledSkills.has(skill.name))
          : project.skills
      return skills.length > 0 ? [{ repo, skills }] : []
    })
  )
  return { projects: scanned.flat(), unread, offline }
}

/** These linked projects' skills, read in place for a running chat's list; no folder is touched.
 *  Rejects while any is unread, so the chat keeps its last list and asks again next turn. */
export async function linkedSkillListing(
  ids: readonly string[],
  repos: readonly Repo[],
  disabledSkills?: ReadonlySet<string>,
  roots: readonly string[] = [],
  bot?: Pick<Bot, 'folder'>,
  botsRoot?: string
): Promise<LinkedSkillListing[]> {
  const { projects, unread } = await scanLinkedProjects(ids, repos, disabledSkills)
  assertLinkedSkillsRead(unread)
  const scanned = [
    ...(bot ? await scanOwnSkills(bot, botsRoot) : []),
    ...projects.map(({ repo, skills }) => ({
      name: repo.displayName,
      skills,
      kind: 'project' as const
    })),
    ...(await scanSkillRoots(roots))
  ]
  return withoutRepeatedSkills(scanned).map(({ name, skills, kind }) => ({
    name,
    kind,
    skills: skills.map(({ folder: _folder, ...skill }) => skill)
  }))
}

/**
 * The bot's linked projects on this host that have skills, with its folder brought up to date: a
 * link per admitted skill under skills/ (plugin-folder agents, Codex, OpenCode) and .claude/skills/
 * (Claude, as an added directory), and none of the projects' settings, plugins, commands or
 * instructions. Kept in place, so a running Claude or Codex loads a linked project's skills, and
 * drops an unlinked one's, without a restart.
 */
export async function linkedSkillProjects(
  bot: Pick<Bot, 'skillProjects'> & { folder?: Bot['folder'] },
  repos: readonly Repo[],
  folder: string,
  disabledSkills?: ReadonlySet<string>,
  roots: readonly string[] = [],
  botsRoot?: string
): Promise<{
  linked: LinkedSkills
  unread: readonly string[]
  offline: readonly OfflineSkillProject[]
}> {
  // Rejects when the folder can't be brought up to date, so no caller takes a partial list.
  const synced = await serialized(folder, async () => {
    const read = await scanLinkedProjects(bot.skillProjects ?? [], repos, disabledSkills)
    const scanned = [
      ...(bot.folder ? await scanOwnSkills({ folder: bot.folder }, botsRoot) : []),
      ...read.projects.map(({ repo, skills }) => ({
        name: repo.displayName,
        path: repo.path,
        skills,
        kind: 'project' as const
      })),
      ...(await scanSkillRoots(roots))
    ]
    const unique = withoutRepeatedSkills(scanned)
    const links = skillLinks(unique.flatMap((project) => project.skills))
    const unlinked = [
      ...(await syncSkillLinks(join(folder, 'skills'), links)),
      ...(await syncSkillLinks(join(folder, '.claude', 'skills'), links))
    ]
    if (unlinked.length > 0) {
      throw new AggregateError(unlinked, 'Some linked project skills could not be linked')
    }
    return { unique, unread: read.unread, offline: read.offline }
  })
  const linked: LinkedSkills = {
    root: { skillsRoot: join(folder, 'skills'), pluginDir: folder, linksOut: true },
    projects: synced.unique.map(({ name, path, skills, kind }) => ({
      name,
      kind,
      repoPath: path,
      skills: skills.map(({ folder: _folder, ...skill }) => skill)
    }))
  }
  return { linked, unread: synced.unread, offline: synced.offline }
}

/** The bot's links changed: its open chats load the skills before their next turn, and its resting
 *  chats' and item comments' `/` menus reread them. */
export function relinkBotSkills(
  bot: Pick<Bot, 'id' | 'folder' | 'skillProjects' | 'folderWorkspaceId'>,
  repos: readonly Repo[],
  disabledSkills?: ReadonlySet<string>,
  roots: readonly string[] = []
): Promise<void> {
  return linkedSkillProjects(bot, repos, botLinkedSkillsFolder(bot.id), disabledSkills, roots)
    .then(
      () => {},
      (error: unknown) => {
        // The folder keeps its last links, which the bot's chats and `/` menus still load.
        console.warn("[bots] the bot's linked project skills could not be relinked", bot.id, error)
      }
    )
    .finally(async () => {
      const { clearSkillDiscoveryCaches } =
        await import('../../skills/discovery/skill-discovery-target')
      clearSkillDiscoveryCaches()
      retireAtRestCommandContext(folderWorkspaceKey(bot.folderWorkspaceId))
    })
}

const unreadView = ({ distro, state, drive }: BlockedWslDistro): BotSkillProjectView['unread'] => ({
  distro,
  why: state === 'offline' && drive ? 'offlineDrive' : state
})

/** Projects as Settings shows them, from the same scan a chat's launch uses. */
export async function botSkillProjectViews(
  repoIds: readonly string[],
  repos: readonly Repo[]
): Promise<BotSkillProjectView[]> {
  return Promise.all(
    repoIds.map(async (repoId): Promise<BotSkillProjectView> => {
      const repo = repos.find((entry) => entry.id === repoId)
      if (!repo) {
        return { repoId, name: repoId, status: 'missing', skillsDir: null, skills: [] }
      }
      if (!isLocalRepo(repo)) {
        return { repoId, name: repo.displayName, status: 'remote', skillsDir: null, skills: [] }
      }
      const blocked = await blockedWslDistroForPath(repo.path)
      const scanned = blocked ? null : await scanSkillProject(repo.path)
      return {
        repoId,
        name: repo.displayName,
        status: 'local',
        skillsDir: scanned?.skillsDir ?? null,
        skills: (scanned?.skills ?? []).map(({ name, description }) => ({ name, description })),
        ...(blocked ? { unread: unreadView(blocked) } : {})
      }
    })
  )
}

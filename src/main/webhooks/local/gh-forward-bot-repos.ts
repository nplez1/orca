// A switch with no list of its own subscribes to the repos the bot works in: the worktrees under its
// home, each resolved through the project that owns it to the GitHub `owner/name` Orca already knows.
import { worktreesUnderHomes } from '../../bots/bot-handed-workspaces'
import type { Bot } from '../../../shared/bot-types'
import { githubRepoFullNameFromRemoteKey } from '../../../shared/github/app/github-app-identity'
import type { Project } from '../../../shared/project/project-types'
import type { Repo } from '../../../shared/repository/repo-types'
import { getRepoIdFromWorktreeId } from '../../../shared/worktree/id'
import type { WorkspaceLineage } from '../../../shared/worktree/lineage-types'
import {
  folderWorkspaceKey,
  type WorkspaceKey
} from '../../../shared/workspace/identity/workspace-scope'

/** What resolving a bot's repos reads, so the caller passes only the store getters it has. */
export type BotRepoSource = {
  getBots: () => readonly Pick<Bot, 'id' | 'folderWorkspaceId'>[]
  getAllWorkspaceLineage: () => Readonly<Record<WorkspaceKey, WorkspaceLineage>>
  getProjects: () => readonly Project[]
  getRepos: () => readonly Repo[]
}

/**
 * The GitHub repos a bot works in, `owner/name`, deduplicated: its home's worktrees only, since a bot's
 * home is a folder rather than a checkout. Empty for a bot that has not worked anywhere yet — which is
 * the honest answer, and the switch says so instead of forwarding no repo.
 */
export function botRepoFullNames(source: BotRepoSource, botId: string): string[] {
  const bot = source.getBots().find((entry) => entry.id === botId)
  if (!bot) {
    return []
  }
  const home = folderWorkspaceKey(bot.folderWorkspaceId)
  const under = worktreesUnderHomes(source.getAllWorkspaceLineage(), [home]).get(home)
  if (!under || under.size === 0) {
    return []
  }
  const projects = source.getProjects()
  const repos = source.getRepos()
  const names = new Set<string>()
  for (const worktreeId of under) {
    const repoId = getRepoIdFromWorktreeId(worktreeId)
    const project = projects.find((entry) => entry.sourceRepoIds.includes(repoId))
    const repo = repos.find((entry) => entry.id === repoId)
    const fullName =
      githubRepoFullNameFromRemoteKey(project?.gitRemoteIdentity?.canonicalKey) ??
      githubRepoFullNameFromRemoteKey(repo?.gitRemoteIdentity?.canonicalKey)
    if (fullName) {
      names.add(fullName)
    }
  }
  return [...names]
}

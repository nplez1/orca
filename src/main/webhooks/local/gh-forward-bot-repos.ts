// A switch with no list of its own subscribes to the repos the bot works in: the worktrees under its
// home, each resolved through the project that owns it to the GitHub `owner/name` Orca already knows.
import { worktreesUnderHomes } from '../../bots/bot-handed-workspaces'
import type { Bot } from '../../../shared/bot-types'
import { githubRepoFullNameFromRemoteKey } from '../../../shared/github/app/github-app-identity'
import type { GitRemoteIdentity } from '../../../shared/git/remotes/git-remote-identity'
import type { Project } from '../../../shared/project/project-types'
import type { Repo } from '../../../shared/repository/repo-types'
import { getRepoIdFromWorktreeId } from '../../../shared/worktree/id'
import type { WorkspaceLineage } from '../../../shared/worktree/lineage-types'
import {
  folderWorkspaceKey,
  type WorkspaceKey
} from '../../../shared/workspace/identity/workspace-scope'

/** The one field of a project this resolution reads: which repos it owns, and their remotes. */
export type ProjectRepoSource = Pick<Project, 'sourceRepoIds' | 'gitRemoteIdentity'>

/** The one field of a repo this resolution reads: its remotes. */
export type RepoRemoteSource = Pick<Repo, 'id' | 'gitRemoteIdentity'>

/**
 * What resolving a bot's repos reads, so the caller passes only the store getters it has — and a test can
 * build a fixture without inventing a whole Project.
 */
export type BotRepoSource = {
  getBots: () => readonly Pick<Bot, 'id' | 'folderWorkspaceId'>[]
  getAllWorkspaceLineage: () => Readonly<Record<WorkspaceKey, WorkspaceLineage>>
  getProjects: () => readonly ProjectRepoSource[]
  getRepos: () => readonly RepoRemoteSource[]
}

/**
 * The GitHub repos a bot works in, `owner/name`, deduplicated: its home's worktrees only, since a bot's
 * home is a folder rather than a checkout. Empty for a bot that has not worked anywhere yet — which is
 * the honest answer, and the switch says so instead of forwarding no repo.
 */
/**
 * The `owner/name` a fork-shaped remote list should forward to, which is the fork's own.
 *
 * Why this is not `canonicalKey`: a fork's checkout keeps its own repository on `origin` and its parent on
 * `upstream`, and the recorded `canonicalKey` names `upstream` — nobody's issues are filed there and no
 * `agent:auto` rule matches it. `remoteKeys` carries both, so `origin`'s own key wins when it is present.
 *
 * Why the host is rewritten: a fork's `origin` is usually cloned over SSH, which GitHub spells
 * `ssh.github.com`, and the shared parser only accepts `github.com`.
 */
export function forwardingRepoFullName(
  identity: GitRemoteIdentity | null | undefined
): string | null {
  const keys = identity?.remoteKeys ?? []
  const own = keys.find((key) => /^ssh\.github\.com\//i.test(String(key)))
  const picked = own ?? identity?.canonicalKey
  if (!picked) {
    return null
  }
  return githubRepoFullNameFromRemoteKey(
    String(picked).replace(/^ssh\.github\.com\//i, 'github.com/')
  )
}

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
      forwardingRepoFullName(project?.gitRemoteIdentity) ??
      forwardingRepoFullName(repo?.gitRemoteIdentity)
    if (fullName) {
      names.add(fullName)
    }
  }
  return [...names]
}

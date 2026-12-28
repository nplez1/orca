// A switch with no list of its own subscribes to the repos the bot works in: the worktrees under its
// home, each resolved through the project that owns it to the GitHub `owner/name` Orca already knows.
import { worktreesUnderHomes } from '../../bots/work/bot-handed-workspaces'
import { normalizeGitHubRemoteHost } from '../../../shared/git/remotes/git-remote-host-alias'
import { gitRemoteIdentityKeys } from '../../../shared/git/remotes/git-remote-identity'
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

/** One record's remotes, whether the record is a repo or the project that owns it. */
type RemoteIdentity = RepoRemoteSource['gitRemoteIdentity']

/** `owner/name` from one remote key, folding the SSH-over-443 alias a fork's own remote uses. */
function nameOfRemoteKey(key: string): string | null {
  const [host, ...tail] = key.trim().split('/')
  if (!host) {
    return null
  }
  // Folded first, or `ssh.github.com/owner/repo` reads as a different repository than it is; and only
  // github.com survives, because a GitLab or GHES remote is not a repo `gh webhook forward` may hook.
  return githubRepoFullNameFromRemoteKey([normalizeGitHubRemoteHost(host), ...tail].join('/'))
}

/**
 * The repo this computer may actually hook: a fork's own remote, never its upstream, because the
 * upstream is someone else's repository and `gh webhook forward` has no rights there.
 */
function forwardableName(identity: RemoteIdentity, upstream: string | null): string | null {
  const names = [
    ...new Set(
      gitRemoteIdentityKeys(identity).flatMap((key) => {
        const name = nameOfRemoteKey(key)
        return name === null ? [] : [name]
      })
    )
  ]
  const canonical = identity ? nameOfRemoteKey(identity.canonicalKey) : null
  const pool = names.filter((name) => name.toLowerCase() !== upstream)
  // `upstream` is absent for a fork whose fork probe did not resolve, and the record still says its
  // canonical key is the upstream: drop that one too, but only while another key remains.
  const prefer =
    identity?.remoteName === 'upstream' ? pool.filter((name) => name !== canonical) : pool
  return prefer[0] ?? pool[0] ?? null
}

/** The fork parent, when the record resolved one: never a repo this computer may hook. */
function upstreamNameOf(repo: RepoRemoteSource | undefined): string | null {
  return repo?.upstream ? `${repo.upstream.owner}/${repo.upstream.repo}`.toLowerCase() : null
}

/** The one field of a project this resolution reads: which repos it owns, and their remotes. */
export type ProjectRepoSource = Pick<Project, 'sourceRepoIds' | 'gitRemoteIdentity'>

/** The fields of a repo this resolution reads: its remotes, and the fork parent it must not forward. */
export type RepoRemoteSource = Pick<Repo, 'id' | 'gitRemoteIdentity' | 'upstream'>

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
    const upstream = upstreamNameOf(repo)
    // The repo's own remotes decide first. The project's are the fallback, walked over its whole key list
    // like the repo's: its key is copied from a repo's identity at creation, so it carries the same fork
    // and upstream pair, and reading only its canonical key would forward the upstream again.
    const fullName =
      forwardableName(repo?.gitRemoteIdentity, upstream) ??
      forwardableName(project?.gitRemoteIdentity, upstream)
    if (fullName) {
      names.add(fullName)
    }
  }
  return [...names]
}

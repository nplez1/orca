import { describe, expect, it } from 'vitest'
import type { WorkspaceLineage } from '../../../shared/worktree/lineage-types'
import {
  botRepoFullNames,
  type BotRepoSource,
  type ProjectRepoSource,
  type RepoRemoteSource
} from './gh-forward-bot-repos'

const BOT = 'bot-1'
const HOME = 'a6d0655b-c3d4-4e98-a8ca-20c243711243'
const REPO_ID = '3dc59eac-16c0-4abf-a5bd-a9150b7a8adf'

/** The one record a fixture cannot spell out: `WorkspaceLineage` carries bookkeeping no case is about. */
function asLineage(fields: Record<string, unknown>): WorkspaceLineage {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: worktreesUnderHomes reads only childWorkspaceKey and parentWorkspaceKey.
  return fields as unknown as WorkspaceLineage
}

const FORK_IDENTITY = {
  canonicalKey: 'github.com/stablyai/orca',
  remoteName: 'upstream',
  remoteUrl: 'https://github.com/stablyai/orca.git',
  remoteKeys: ['github.com/stablyai/orca', 'ssh.github.com/nplez1/orca']
}

/** The owner's own checkout, imported under the upstream project: the fork case in one record. */
function source(overrides: { readonly worktreeUnderHome?: boolean } = {}): BotRepoSource {
  const child = `worktree:${REPO_ID}::/Volumes/Storage/Code/orca/wh-e2e-test2`
  const parent =
    overrides.worktreeUnderHome === false ? `worktree:${REPO_ID}::/other` : `folder:${HOME}`
  return {
    getBots: () => [{ id: BOT, folderWorkspaceId: HOME }],
    getAllWorkspaceLineage: () => ({
      [child]: asLineage({ childWorkspaceKey: child, parentWorkspaceKey: parent })
    }),
    getProjects: () => [
      {
        sourceRepoIds: [REPO_ID],
        gitRemoteIdentity: {
          canonicalKey: 'github.com/stablyai/orca',
          remoteName: 'upstream',
          remoteUrl: 'https://github.com/stablyai/orca.git'
        }
      }
    ],
    getRepos: () => [
      {
        id: REPO_ID,
        // A fork: its own remote is the ssh one, and the upstream is not this computer's to hook.
        upstream: { owner: 'stablyai', repo: 'orca' },
        gitRemoteIdentity: FORK_IDENTITY
      }
    ]
  }
}

/** The same bot with one repo record replaced: every case below differs only in that record. */
function withRepo(repo: RepoRemoteSource, project?: ProjectRepoSource): BotRepoSource {
  const base = source()
  return {
    ...base,
    getRepos: () => [repo],
    getProjects: () => (project === undefined ? base.getProjects() : [project])
  }
}

describe("a bot's repos", () => {
  it('is the fork the owner can hook, not the upstream the project is named after', () => {
    expect(botRepoFullNames(source(), BOT)).toEqual(['nplez1/orca'])
  })

  it('is empty for a bot with no worktree under its home', () => {
    expect(botRepoFullNames(source({ worktreeUnderHome: false }), BOT)).toEqual([])
  })

  it('is the fork when the fork probe never resolved but the record still names it', () => {
    // `repo.upstream` absent is "not a fork, or a fork we could not resolve": the record's own
    // remoteName still says its canonical key is the upstream.
    const fork = { id: REPO_ID, gitRemoteIdentity: FORK_IDENTITY }
    expect(botRepoFullNames(withRepo(fork), BOT)).toEqual(['nplez1/orca'])
  })

  it('is an ordinary repo on its own remote', () => {
    const plain = {
      id: REPO_ID,
      gitRemoteIdentity: {
        canonicalKey: 'github.com/stablyai/orca',
        remoteName: 'origin',
        remoteUrl: 'https://github.com/stablyai/orca.git'
      }
    }
    expect(botRepoFullNames(withRepo(plain), BOT)).toEqual(['stablyai/orca'])
  })

  it('falls back to the project when the checkout remote is not GitHub', () => {
    const gitlab = {
      id: REPO_ID,
      gitRemoteIdentity: {
        canonicalKey: 'gitlab.com/nplez1/orca',
        remoteName: 'origin',
        remoteUrl: 'git@gitlab.com:nplez1/orca.git'
      }
    }
    // A GitLab remote is not a repo `gh webhook forward` may hook; the project's GitHub key is.
    expect(botRepoFullNames(withRepo(gitlab), BOT)).toEqual(['stablyai/orca'])
  })

  it('falls back to the project when the record has no remote identity at all', () => {
    const bare = { id: REPO_ID }
    expect(botRepoFullNames(withRepo(bare), BOT)).toEqual(['stablyai/orca'])
  })

  it('falls back to the project’s own key when the record says nothing and the project is a fork', () => {
    // The project's record carries the fork's remotes, not only the upstream its canonical key names:
    // reading the canonical key alone would answer `stablyai/orca`, the mis-resolution this PR ends.
    const bare = { id: REPO_ID }
    const forkProject = { sourceRepoIds: [REPO_ID], gitRemoteIdentity: FORK_IDENTITY }
    expect(botRepoFullNames(withRepo(bare, forkProject), BOT)).toEqual(['nplez1/orca'])
  })

  it('is empty when the fork probe resolved and the record is only the upstream', () => {
    // The project's key is the upstream here, so the fallback would name the repository this computer
    // has no rights to hook: the record says that repo is its upstream, and that is the end of it.
    const upstreamOnly = {
      id: REPO_ID,
      upstream: { owner: 'stablyai', repo: 'orca' },
      gitRemoteIdentity: {
        canonicalKey: 'github.com/stablyai/orca',
        remoteName: 'origin',
        remoteUrl: 'https://github.com/stablyai/orca.git',
        remoteKeys: ['github.com/stablyai/orca']
      }
    }
    expect(botRepoFullNames(withRepo(upstreamOnly), BOT)).toEqual([])
  })

  it('is empty when nothing carries a GitHub name', () => {
    const gitlab = {
      id: REPO_ID,
      gitRemoteIdentity: {
        canonicalKey: 'gitlab.com/nplez1/orca',
        remoteName: 'origin',
        remoteUrl: 'git@gitlab.com:nplez1/orca.git'
      }
    }
    const project: ProjectRepoSource = { sourceRepoIds: [REPO_ID] }
    expect(botRepoFullNames(withRepo(gitlab, project), BOT)).toEqual([])
  })
})

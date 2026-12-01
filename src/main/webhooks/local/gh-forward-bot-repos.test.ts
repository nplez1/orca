import { describe, expect, it } from 'vitest'
import type { Project } from '../../../shared/project/project-types'
import type { Repo } from '../../../shared/repository/repo-types'
import type { WorkspaceLineage } from '../../../shared/worktree/lineage-types'
import { botRepoFullNames, type BotRepoSource } from './gh-forward-bot-repos'

const BOT = 'bot-1'
const HOME = 'a6d0655b-c3d4-4e98-a8ca-20c243711243'
const REPO_ID = '3dc59eac-16c0-4abf-a5bd-a9150b7a8adf'

/** The owner's own checkout, imported under the upstream project: the fork case in one record. */
function source(overrides: { readonly worktreeUnderHome?: boolean } = {}): BotRepoSource {
  const child = `worktree:${REPO_ID}::/Volumes/Storage/Code/orca/wh-e2e-test2`
  const parent =
    overrides.worktreeUnderHome === false ? `worktree:${REPO_ID}::/other` : `folder:${HOME}`
  const lineage: Record<string, WorkspaceLineage> = {
    [child]: { childWorkspaceKey: child, parentWorkspaceKey: parent } as unknown as WorkspaceLineage
  }
  return {
    getBots: () => [{ id: BOT, folderWorkspaceId: HOME }],
    getAllWorkspaceLineage: () => lineage,
    getProjects: () => [
      {
        id: 'github:stablyai/orca',
        sourceRepoIds: [REPO_ID],
        gitRemoteIdentity: { canonicalKey: 'github.com/stablyai/orca' }
      } as unknown as Project
    ],
    getRepos: () => [
      {
        id: REPO_ID,
        // A fork: its own remote is the ssh one, and the upstream is not this computer's to hook.
        upstream: { owner: 'stablyai', repo: 'orca' },
        gitRemoteIdentity: {
          canonicalKey: 'github.com/stablyai/orca',
          remoteName: 'upstream',
          remoteUrl: 'https://github.com/stablyai/orca.git',
          remoteKeys: ['github.com/stablyai/orca', 'ssh.github.com/nplez1/orca']
        }
      } as unknown as Repo
    ]
  }
}

describe("a bot's repos", () => {
  it('is the fork the owner can hook, not the upstream the project is named after', () => {
    expect(botRepoFullNames(source(), BOT)).toEqual(['nplez1/orca'])
  })

  it('is empty for a bot with no worktree under its home', () => {
    expect(botRepoFullNames(source({ worktreeUnderHome: false }), BOT)).toEqual([])
  })
})

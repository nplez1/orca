import { describe, expect, it } from 'vitest'
import {
  botRepoFullNames,
  forwardingRepoFullName,
  type BotRepoSource
} from './gh-forward-bot-repos'
import type { GitRemoteIdentity } from '../../../shared/git/remotes/git-remote-identity'
import { folderWorkspaceKey } from '../../../shared/workspace/identity/workspace-scope'

// Why this file: a fork's checkout records `canonicalKey` as *upstream*, so resolving a bot's repos from it
// forwarded somebody else's repository — the switch read "live", the `agent:auto` rule matched nothing, and
// the fork's own events were never streamed. The shape below is this machine's real Orca identity.
const FORK_IDENTITY = {
  canonicalKey: 'github.com/stablyai/orca',
  remoteName: 'upstream',
  remoteUrl: 'https://github.com/stablyai/orca.git',
  remoteKeys: ['github.com/stablyai/orca', 'ssh.github.com/nplez1/orca']
}

describe('the repo a bot forwards for', () => {
  it('takes the fork’s own remote, not the upstream a fork records as canonical', () => {
    expect(forwardingRepoFullName(FORK_IDENTITY)).toBe('nplez1/orca')
  })

  it('reads a plain github.com identity unchanged', () => {
    expect(
      forwardingRepoFullName({
        canonicalKey: 'github.com/nplez1/homelab',
        remoteName: 'origin',
        remoteUrl: 'git@github.com:nplez1/homelab.git'
      } satisfies GitRemoteIdentity)
    ).toBe('nplez1/homelab')
  })

  it('resolves nothing for a remote that is not GitHub', () => {
    expect(
      forwardingRepoFullName({
        canonicalKey: 'gitlab.com/acme/widgets',
        remoteName: 'origin',
        remoteUrl: 'https://gitlab.com/acme/widgets.git'
      } satisfies GitRemoteIdentity)
    ).toBeNull()
    expect(forwardingRepoFullName(undefined)).toBeNull()
  })
})

describe('botRepoFullNames', () => {
  it('follows the worktrees under the bot’s home to the fork’s repo', () => {
    const home = folderWorkspaceKey('folder-1')
    const worktreeId = 'repo-1::/Volumes/Storage/Code/orca/issue-7'
    // The fixture supplies only the getters `botRepoFullNames` reads; `BotRepoSource` names exactly those.
    const lineage = {
      [`worktree:${worktreeId}`]: {
        childWorkspaceKey: `worktree:${worktreeId}` as const,
        parentWorkspaceKey: home,
        origin: 'orchestration' as const,
        capture: { source: 'orchestration-context' as const, confidence: 'explicit' as const },
        createdAt: 1_796_000_000_000
      }
    }
    const partial = {
      getBots: () => [{ id: 'bot-1', folderWorkspaceId: 'folder-1' }],
      getAllWorkspaceLineage: () => lineage,
      getProjects: () => [
        { id: 'project-1', sourceRepoIds: ['repo-1'], gitRemoteIdentity: FORK_IDENTITY }
      ],
      getRepos: () => [{ id: 'repo-1', displayName: 'Orca', gitRemoteIdentity: FORK_IDENTITY }]
    }
    const source: BotRepoSource = partial

    expect(botRepoFullNames(source, 'bot-1')).toEqual(['nplez1/orca'])
  })
})

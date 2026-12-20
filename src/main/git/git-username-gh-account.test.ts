import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ gitExec: vi.fn(), ghExec: vi.fn() }))

vi.mock('./command-runner/git-exec-file', () => ({
  gitExecFileAsync: mocks.gitExec,
  extractExecError: () => ({ stdout: '', stderr: '' })
}))
vi.mock('./command-runner/hosted-cli/gh-exec-file', () => ({
  ghExecFileAsync: mocks.ghExec,
  ghExecFileWithScopeAsync: mocks.ghExec
}))
vi.mock('../../shared/git/refs/git-default-base-ref', () => ({
  resolveDefaultBaseRefViaExec: async () => 'refs/remotes/origin/main'
}))

import {
  resetGhLoginCacheForTests,
  resolveLocalGitUsername,
  resolveLocalGitUsernameDetailed
} from './repositories/git-username'

/** A GitHub-remote checkout whose git config holds nothing that names a login. */
function gitConfig(
  overrides: Record<string, string> = {}
): (argv: string[]) => Promise<{ stdout: string; stderr: string }> {
  const values: Record<string, string> = {
    'remote -v':
      'origin\tgit@github.com:acme/repo.git (fetch)\norigin\tgit@github.com:acme/repo.git (push)',
    'branch --show-current': 'feature',
    'config --get branch.feature.remote': 'origin',
    'remote get-url -- origin': 'git@github.com:acme/repo.git',
    'config --get user.name': '',
    ...overrides
  }
  return async (argv: string[]) => {
    const stdout = values[argv.join(' ')] ?? ''
    if (!stdout) {
      throw new Error(`git ${argv.join(' ')} failed`)
    }
    return { stdout, stderr: '' }
  }
}

const bound = { host: 'github.com', user: 'bound-user' }

beforeEach(() => {
  resetGhLoginCacheForTests()
  mocks.gitExec.mockReset()
  mocks.ghExec.mockReset()
  mocks.gitExec.mockImplementation(gitConfig())
  mocks.ghExec.mockResolvedValue({ stdout: 'ambient-user\n', stderr: '' })
})

describe('git username account binding', () => {
  it('takes the branch prefix from the repo pinned account without probing gh', async () => {
    await expect(resolveLocalGitUsernameDetailed('/repo', bound)).resolves.toEqual({
      username: 'bound-user',
      authoritative: true
    })
    expect(mocks.ghExec).not.toHaveBeenCalled()
  })

  it('keeps probing for a binding on a host the remote gate cannot classify', async () => {
    await expect(
      resolveLocalGitUsernameDetailed('/repo', { host: 'github.acme.com', user: 'bound-user' })
    ).resolves.toEqual({ username: 'ambient-user', authoritative: true })
    expect(mocks.ghExec).toHaveBeenCalled()
  })

  it('still probes the ambient login for an unbound repo', async () => {
    await expect(resolveLocalGitUsernameDetailed('/repo')).resolves.toEqual({
      username: 'ambient-user',
      authoritative: true
    })
    expect(mocks.ghExec).toHaveBeenCalledWith(
      ['api', '--cache', '60s', 'user', '-q', '.login'],
      expect.anything()
    )
  })

  it('keeps an explicit github.user config ahead of the binding', async () => {
    mocks.gitExec.mockImplementation(gitConfig({ 'config --get github.user': 'configured' }))

    await expect(resolveLocalGitUsername('/repo', bound)).resolves.toBe('configured')
    expect(mocks.ghExec).not.toHaveBeenCalled()
  })
})

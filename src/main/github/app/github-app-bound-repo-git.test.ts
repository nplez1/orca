import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const credentials = {
  appId: 5739055,
  slug: 'lab-agent-np',
  privateKeyPem: 'sealed:key',
  installations: [
    {
      id: 181472560,
      account: 'nplez1',
      repositorySelection: 'all' as const,
      repositories: [],
      contentsWrite: true
    }
  ]
}

let stored: typeof credentials | null = credentials

vi.mock('./github-app-credentials', () => ({
  readGithubAppCredentials: async () => stored
}))

// The per-bot config is written under the bots root; a test must not touch the real one.
const root = mkdtempSync(join(tmpdir(), 'orca-bot-gitconfig-'))
vi.mock('../../bots/bot-home', () => ({ botsRootFolder: () => root }))

const { appBoundRepoGitLaunchEnv, appBoundSessionGitEnv, isAppBoundGitRepo } =
  await import('./github-app-bound-repo-git')
const { APP_BOUND_GIT_ENV_MARKER } = await import('./github-app-git-credential-env')

const APP_BINDING = { host: 'github.com', user: 'lab-agent-np[bot]', kind: 'app' as const }

beforeEach(() => {
  stored = credentials
})

describe('isAppBoundGitRepo', () => {
  it('answers for a project bound to the connected App', async () => {
    await expect(isAppBoundGitRepo({ path: '/repos/orca', ghAccount: APP_BINDING })).resolves.toBe(
      true
    )
  })

  it('refuses a project whose git runs inside WSL, where Orca’s helper cannot run', async () => {
    const error = await isAppBoundGitRepo({
      path: '/repos/orca',
      ghAccount: APP_BINDING,
      wslDistro: 'Ubuntu'
    }).catch((caught: unknown) => caught)
    expect(error).toMatchObject({
      code: 'gh_bound_account_unavailable',
      message: expect.stringContaining('WSL distro Ubuntu')
    })
  })

  it('leaves a project bound to a person alone, distro or not', async () => {
    await expect(
      isAppBoundGitRepo({
        path: '/repos/orca',
        ghAccount: { host: 'github.com', user: 'nplez1' },
        wslDistro: 'Ubuntu'
      })
    ).resolves.toBe(false)
  })
})

describe('a bot’s git identity', () => {
  it('binds a project that is not bound at all, because the bot itself asked for the App', async () => {
    const env = await appBoundRepoGitLaunchEnv({
      repo: { path: '/repos/orca' },
      botId: 'bot-1',
      identity: 'app'
    })

    expect(env.GIT_CONFIG_GLOBAL).toMatch(/\.gitconfig$/)
    // The marker is what makes a push typed in its terminal checked instead of silently using the owner.
    expect(env[APP_BOUND_GIT_ENV_MARKER]).toBe('1')
  })

  it('keeps the owner’s identity when that bot chose it, even in a project bound to the App', async () => {
    await expect(
      appBoundRepoGitLaunchEnv({
        repo: { path: '/repos/orca', ghAccount: APP_BINDING },
        botId: 'bot-1',
        identity: 'owner'
      })
    ).resolves.toEqual({})
  })

  it('refuses to act as an App that is not connected, rather than falling back to the owner', async () => {
    stored = null
    const error = await appBoundRepoGitLaunchEnv({
      repo: { path: '/repos/orca' },
      botId: 'bot-1',
      identity: 'app'
    }).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(Error)
    expect(String(error)).toContain('no App is connected on this computer')
  })

  it('writes a session-wide config when the bot works outside any bound project', async () => {
    const env = await appBoundSessionGitEnv({
      botId: 'bot-3',
      label: '/bots/bot-3',
      author: { name: 'lab-agent-np[bot]', email: 'lab-agent-np[bot]@users.noreply.github.com' }
    })

    const text = readFileSync(String(env.GIT_CONFIG_GLOBAL), 'utf8')
    // The helper asks the installation, so a repository outside the project still answers.
    // The config quotes the helper, so the value git reads back carries the escaped argument:
    // `!f() { … git-credential "$@" --as-app; }; f`.
    expect(text).toContain('f() {')
    expect(text).toContain('--as-app')
    expect(text).toContain('insteadOf = ssh://git@ssh.github.com:443/')
    expect(text).toContain('name = lab-agent-np[bot]')
  })

  it('writes the author a commit in its worktree is made as', async () => {
    const env = await appBoundRepoGitLaunchEnv({
      repo: { path: '/repos/other' },
      botId: 'bot-2',
      identity: 'app',
      author: {
        name: 'lab-agent-np[bot]',
        email: '356083733+lab-agent-np[bot]@users.noreply.github.com'
      }
    })

    const text = readFileSync(String(env.GIT_CONFIG_GLOBAL), 'utf8')
    expect(text).toContain('name = lab-agent-np[bot]')
    expect(text).toContain('email = 356083733+lab-agent-np[bot]@users.noreply.github.com')
    // The credential half is unchanged: the token is still minted when git asks for one.
    expect(text).toContain('[credential]')
    // A checkout's own .git/config sets a user and would outrank this file, so authorship is also in the
    // environment — which outranks that.
    expect(env).toMatchObject({
      GIT_AUTHOR_NAME: 'lab-agent-np[bot]',
      GIT_AUTHOR_EMAIL: '356083733+lab-agent-np[bot]@users.noreply.github.com',
      GIT_COMMITTER_EMAIL: '356083733+lab-agent-np[bot]@users.noreply.github.com'
    })
  })
})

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
vi.mock('../../bots/workspaces/bot-home', () => ({ botsRootFolder: () => root }))

const { appBoundBotGitEnv, isAppBoundGitRepo } = await import('./github-app-bound-repo-git')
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
  it('answers for any repository the App covers, not only one bound project', async () => {
    // A bot's choice is its own: its Home Chat is not a repository, and it works in checkouts it opens.
    const env = await appBoundBotGitEnv({ botId: 'bot-1', label: '/bots/bot-1' })

    expect(env.GIT_CONFIG_GLOBAL).toMatch(/session\.gitconfig$/)
    expect(env[APP_BOUND_GIT_ENV_MARKER]).toBe('1')
    // Nothing unattended may stop to ask for a password.
    expect(env.GIT_TERMINAL_PROMPT).toBe('0')
    expect(readFileSync(String(env.GIT_CONFIG_GLOBAL), 'utf8')).toContain('--as-app')
  })

  it('refuses to act as an App that is not connected, rather than falling back to the owner', async () => {
    stored = null
    const error = await appBoundBotGitEnv({ botId: 'bot-1', label: '/bots/bot-1' }).catch(
      (caught: unknown) => caught
    )

    expect(String(error)).toContain('no App is connected on this computer')
  })

  it('refuses a session whose git runs inside WSL, where the helper cannot run', async () => {
    // gh would be the App and git the distro's login: the split this setting exists to remove.
    const error = await appBoundBotGitEnv({
      botId: 'bot-1',
      label: '/bots/bot-1',
      wslDistro: 'Ubuntu'
    }).catch((caught: unknown) => caught)

    expect(String(error)).toContain('WSL distro Ubuntu')
  })

  it('writes the author a commit in its worktree is made as', async () => {
    const env = await appBoundBotGitEnv({
      botId: 'bot-2',
      label: '/bots/bot-2',
      author: {
        name: 'lab-agent-np[bot]',
        email: '356083733+lab-agent-np[bot]@users.noreply.github.com'
      }
    })

    const text = readFileSync(String(env.GIT_CONFIG_GLOBAL), 'utf8')
    expect(text).toContain('name = lab-agent-np[bot]')
    expect(text).toContain('email = 356083733+lab-agent-np[bot]@users.noreply.github.com')
    // A checkout's own .git/config sets a user and would outrank this file, so authorship is also in the
    // environment — which outranks that.
    expect(env).toMatchObject({
      GIT_AUTHOR_NAME: 'lab-agent-np[bot]',
      GIT_AUTHOR_EMAIL: '356083733+lab-agent-np[bot]@users.noreply.github.com',
      GIT_COMMITTER_EMAIL: '356083733+lab-agent-np[bot]@users.noreply.github.com'
    })
  })
})

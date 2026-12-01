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

vi.mock('../github/app/github-app-credentials', () => ({
  readGithubAppCredentials: async () => stored
}))
vi.mock('../github/app/github-app-installation-token', () => ({
  installationToken: async () => ({ token: 'minted-token', expiresAtMs: 1 })
}))
// The bot user id lookup is best effort; here it fails, which must leave the login form rather than nothing.
vi.mock('../network/http-client', () => ({
  getMainHttpClient: () => ({ fetch: async () => ({ ok: false, json: async () => ({}) }) })
}))

const { botGithubAppLaunch, resolveBotGithubIdentity } = await import('./bot-gh-app-identity')

beforeEach(() => {
  stored = credentials
})

describe('a bot’s GitHub identity', () => {
  it('follows the App when one is connected and the bot never chose', async () => {
    await expect(resolveBotGithubIdentity({})).resolves.toBe('app')
  })

  it('follows the owner when no App is connected and the bot never chose', async () => {
    stored = null
    await expect(resolveBotGithubIdentity({})).resolves.toBe('owner')
  })

  it('keeps the bot’s own choice either way, so the host cannot silently overrule it', async () => {
    await expect(resolveBotGithubIdentity({ githubIdentity: 'owner' })).resolves.toBe('owner')
    stored = null
    await expect(resolveBotGithubIdentity({ githubIdentity: 'app' })).resolves.toBe('app')
  })

  it('hands a bot that chose the owner no App env, even with an App connected', async () => {
    // The identity is a choice about that bot, so an unreadable or unwanted App must not reach its launch.
    await expect(botGithubAppLaunch({ identity: 'owner' })).resolves.toMatchObject({
      env: {},
      installationId: null
    })
  })

  it('gives a bot acting as the App both its gh token and the author its commits carry', async () => {
    const launch = await botGithubAppLaunch({ identity: 'app' })

    expect(launch.env.GH_TOKEN).toBe('minted-token')
    expect(launch.installationId).toBe(181472560)
    expect(launch.author).toEqual({
      name: 'lab-agent-np[bot]',
      email: 'lab-agent-np[bot]@users.noreply.github.com'
    })
  })

  it('refuses a bot set to the App when none is connected, rather than writing as the owner', async () => {
    stored = null
    // The bot cannot act as what is not here, and the ambient sign-in would author its work as its owner.
    await expect(botGithubAppLaunch({ identity: 'app' })).rejects.toThrow(
      'no App is connected on this computer'
    )
  })

  it('leaves an unchosen bot alone when no App is connected, which is the owner fallback', async () => {
    stored = null
    await expect(botGithubAppLaunch({})).resolves.toMatchObject({ env: {}, installationId: null })
  })
})

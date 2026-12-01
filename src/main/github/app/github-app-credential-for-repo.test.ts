import { describe, expect, it, vi } from 'vitest'

const credentials = {
  appId: 5739055,
  slug: 'lab-agent-np',
  privateKeyPem: 'sealed:key',
  installations: [
    {
      id: 181472560,
      account: 'nplez1',
      repositorySelection: 'selected' as const,
      repositories: ['nplez1/orca'],
      contentsWrite: true
    }
  ]
}

vi.mock('./github-app-credentials', () => ({ readGithubAppCredentials: async () => credentials }))
vi.mock('./github-app-installation-token', () => ({
  installationToken: async () => ({ token: 'minted', expiresAtMs: 1 })
}))

const { appCredentialForRepo } = await import('./github-app-credential-for-repo')

describe('a token for whatever repository git names', () => {
  it('answers as the installation’s login for a repository it covers', async () => {
    await expect(appCredentialForRepo('nplez1/orca.git')).resolves.toEqual({
      username: 'lab-agent-np[bot]',
      password: 'minted'
    })
  })

  it('refuses a repository the installation does not cover, rather than falling back', async () => {
    // Outside the installation there is no token to give: the push must fail, not act as the owner.
    await expect(appCredentialForRepo('someone/else.git')).rejects.toThrow(
      'which the connected GitHub App is not installed on'
    )
  })
})

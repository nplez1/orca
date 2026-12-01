// The App's token for whatever repository git names, with no project in the question: a bot acting as this
// host's App works across checkouts, so the installation — not one project's binding — decides what answers.
import {
  githubAppBotLogin,
  githubAppInstallationFor,
  githubRepoFullNameFromCredentialPath
} from '../../../shared/github/app/github-app-identity'
import type { GithubAppGitCredentialResult } from '../../../shared/rpc-contract/github/github-app-params'
import { getMainHttpClient } from '../../network/http-client'
import { readGithubAppCredentials } from './github-app-credentials'
import { installationToken } from './github-app-installation-token'

export async function appCredentialForRepo(
  requestPath: string
): Promise<GithubAppGitCredentialResult> {
  const credentials = await readGithubAppCredentials()
  if (!credentials) {
    throw new Error(
      'No GitHub App is connected on this computer, so git cannot act as one. Connect it in Settings › Bots.'
    )
  }
  const requested = githubRepoFullNameFromCredentialPath(requestPath)
  const installation = githubAppInstallationFor(credentials.installations, requested ?? undefined)
  if (!requested || !installation) {
    throw new Error(
      `git asked for ${requested ?? 'a repository it did not name'}, which the connected GitHub App is not installed on, so Orca did not hand it a token.`
    )
  }
  const { token } = await installationToken({
    credentials,
    installationId: installation.id,
    fetch: getMainHttpClient().fetch
  })
  return { username: githubAppBotLogin(credentials.slug), password: token }
}

// A bot's `gh` acting as the connected GitHub App, so a bot's comments, reviews and pull requests are
// authored by `slug[bot]` and never by the person who happens to be signed in.
import { isPathInsideOrEqual } from '../../shared/file-access/cross-platform-path'
import type { BotGithubIdentity } from '../../shared/bots/bot-record-schemas'
import type { GhAccountBinding } from '../../shared/github/accounts/account-binding'
import {
  githubAppBotLogin,
  githubAppInstallationFor,
  githubAppTokenNeedsRefresh,
  githubRepoFullNameFromRemoteKey
} from '../../shared/github/app/github-app-identity'
import { readGithubAppCredentials } from '../github/app/github-app-credentials'
import { appIdentityEpoch } from '../github/app/github-app-identity-epoch'
import { installationToken } from '../github/app/github-app-installation-token'
import { getMainHttpClient } from '../network/http-client'

export const BOT_GH_APP_TOKEN_ENV = 'GH_TOKEN'

/**
 * What a bot's `gh` and its git act as. The bot's own choice wins; absent, an App connected on this host is
 * the default and the owner is the fallback, so a bot on an App host writes as `<slug>[bot]` unless told
 * otherwise and a bot on a plain host is unchanged.
 */
export async function resolveBotGithubIdentity(bot: {
  githubIdentity?: BotGithubIdentity | null
}): Promise<BotGithubIdentity> {
  if (bot.githubIdentity) {
    return bot.githubIdentity
  }
  return (await readGithubAppCredentials()) ? 'app' : 'owner'
}

/**
 * What one launch's `gh` acts as: the env its commands need, the installation they act as (null when no App
 * is connected), and the identity epoch they launched under, so a later change can be told apart.
 */
export type BotGithubAppLaunch = {
  env: Record<string, string>
  installationId: number | null
  /** When the token in `env` dies: the session's own deadline, not whatever the shared cache holds later. */
  expiresAtMs: number | null
  epoch: number
  /** Who a commit made in this bot's worktree is authored as, while it acts as the App. */
  author?: { name: string; email: string }
}

/**
 * The env a bot's commands need to act as the App, or an empty env when no App is connected.
 *
 * A connected App that cannot produce a token fails the launch instead of falling back to the ambient `gh`
 * sign-in: a bot that quietly comments as you is worse than a bot that refuses to start.
 */
export async function botGithubAppLaunch(
  input: {
    /** `owner/name` of the repo this launch is for, when Orca knows one. */
    repoFullName?: string
    /** The bot's own choice; absent is the default, which follows whether an App is connected. */
    identity?: BotGithubIdentity | null
  } = {}
): Promise<BotGithubAppLaunch> {
  const epoch = appIdentityEpoch()
  if (input.identity === 'owner') {
    // Chosen deliberately, so the App is not even read: a bot told to act as its owner must not fail
    // because an App on this host is unreadable.
    return { env: {}, installationId: null, expiresAtMs: null, epoch }
  }
  const credentials = await readGithubAppCredentials()
  if (!credentials) {
    if (input.identity === 'app') {
      // Told to act as an App that is not here: refuse, because the ambient sign-in would write as the owner
      // while the bot believed it was the bot identity.
      throw new Error(
        'This bot is set to act as the GitHub App, and no App is connected on this computer. Connect the App in Settings › Bots, or set this bot to use your own GitHub account.'
      )
    }
    return { env: {}, installationId: null, expiresAtMs: null, epoch }
  }
  const installation = githubAppInstallationFor(credentials.installations, input.repoFullName)
  if (!installation) {
    throw new Error(
      input.repoFullName
        ? `The connected GitHub App is not installed on ${input.repoFullName}, so a bot cannot act as it there. Install the App on that repository, or disconnect it.`
        : 'The connected GitHub App is installed nowhere, so a bot cannot act as it. Install it, then try again.'
    )
  }
  const { token, expiresAtMs } = await installationToken({
    credentials,
    installationId: installation.id,
    fetch: getMainHttpClient().fetch
  })
  return {
    env: { [BOT_GH_APP_TOKEN_ENV]: token, GH_PROMPT_DISABLED: '1' },
    installationId: installation.id,
    expiresAtMs,
    epoch,
    author: {
      name: githubAppBotLogin(credentials.slug),
      email: await botNoreplyEmail(credentials.slug, token)
    }
  }
}

/** A bot user's id is in its noreply address; read once per slug, and only for a commit author. */
const botUserIds = new Map<string, number | null>()

/**
 * The address GitHub links to a bot account: `<id>+<slug>[bot]@users.noreply.github.com`. The id needs one
 * lookup; without it the address is still the bot's login form, so a failed lookup never fabricates a person.
 */
async function botNoreplyEmail(slug: string, token: string): Promise<string> {
  const login = githubAppBotLogin(slug)
  const known = botUserIds.get(slug)
  if (known === null) {
    return `${login}@users.noreply.github.com`
  }
  if (known === undefined) {
    const id = await fetchBotUserId(login, token)
    botUserIds.set(slug, id)
    return id === null
      ? `${login}@users.noreply.github.com`
      : `${id}+${login}@users.noreply.github.com`
  }
  return `${known}+${login}@users.noreply.github.com`
}

/** An account's numeric id, when the answer is shaped like GitHub's. */
function githubIdOf(value: unknown): number | null {
  return typeof value === 'object' &&
    value !== null &&
    'id' in value &&
    typeof value.id === 'number'
    ? value.id
    : null
}

async function fetchBotUserId(login: string, token: string): Promise<number | null> {
  try {
    const answer = await getMainHttpClient().fetch(
      `https://api.github.com/users/${encodeURIComponent(login)}`,
      {
        // A stalled lookup must not hold a launch: the login form is a fine answer.
        signal: AbortSignal.timeout(5_000),
        headers: {
          accept: 'application/vnd.github+json',
          authorization: `Bearer ${token}`,
          'user-agent': 'orca'
        }
      }
    )
    if (!answer.ok) {
      return null
    }
    return githubIdOf(await answer.json())
  } catch {
    return null
  }
}

/** A repo as far as this needs it: where it is on disk, the worktrees it owns, the remote key that names it on
 *  GitHub, the distro its git runs inside, and the account bound to it, so a push typed in a bot's terminal
 *  acts as the same identity its gh does. */
export type LaunchRepo = {
  path: string
  /** Registered worktree folders, which live outside `path`: a launch there is still this project. */
  worktreePaths?: readonly string[]
  /** The distro this project's git runs inside, where Orca's own helper cannot run. */
  wslDistro?: string
  gitRemoteIdentity?: { canonicalKey: string } | null
  ghAccount?: GhAccountBinding
}

/** The identity a launch recorded, as `BotLaunchedTools.appIdentity` holds it. */
export type LaunchedAppIdentity = {
  epoch: number
  installationId: number | null
  expiresAtMs: number | null
  /** What that launch resolved to, so a settings change can be told from a token refresh. */
  identity?: BotGithubIdentity
}

/**
 * Whether the App a session launched as still holds: a connect or a disconnect since then, or a token
 * inside the refresh margin — which would otherwise 401 an hour into a bot's chat.
 */
export function botGithubAppIdentityOutdated(
  launched: LaunchedAppIdentity,
  nowMs: number = Date.now()
): boolean {
  if (appIdentityEpoch() !== launched.epoch) {
    return true
  }
  // The session's own token, not the cache: a sibling launch can replace the cached one and hide this one's
  // expiry, which is exactly how a chat 401s while every check says it is current.
  return launched.installationId !== null && githubAppTokenNeedsRefresh(launched.expiresAtMs, nowMs)
}

/**
 * The repos a launch directory sits in, deepest first. A project's worktrees live outside its own folder, so
 * its registered worktrees count as it: a bot working in one is working in that project.
 */
function launchReposOf(
  repos: readonly LaunchRepo[],
  launchDirectory: string
): readonly LaunchRepo[] {
  return (
    repos
      .map((repo) => ({
        repo,
        depth: [repo.path, ...(repo.worktreePaths ?? [])]
          .filter((folder) => folder && isPathInsideOrEqual(folder, launchDirectory))
          .reduce((deepest, folder) => Math.max(deepest, folder.length), 0)
      }))
      .filter((entry) => entry.depth > 0)
      // The deepest match wins: a repository inside another one's folder is the one being worked in.
      .sort((a, b) => b.depth - a.depth)
      .map((entry) => entry.repo)
  )
}

/** The `owner/name` of the repository a launch directory sits in, when Orca already knows one. A bot's own
 *  home is not in a repository, so this is usually nothing — and then the App's first installation is used. */
export function githubRepoFullNameOfLaunch(
  repos: readonly LaunchRepo[],
  launchDirectory: string
): string | undefined {
  for (const repo of launchReposOf(repos, launchDirectory)) {
    const fullName = githubRepoFullNameFromRemoteKey(repo.gitRemoteIdentity?.canonicalKey)
    if (fullName) {
      return fullName
    }
  }
  return undefined
}

/** The registered repo a launch directory sits in, if any: the same deepest match the App identity uses. */
export function launchRepoOf(
  repos: readonly LaunchRepo[],
  launchDirectory: string
): LaunchRepo | undefined {
  return launchReposOf(repos, launchDirectory)[0]
}

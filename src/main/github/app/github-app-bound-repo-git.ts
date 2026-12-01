// A repository bound to the App gets its bound identity in git too: Orca's own pushes and a bot's terminal
// both reach GitHub as `slug[bot]`. A repository bound to a user keeps the ambient git login untouched.
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { delimiter, dirname, join } from 'node:path'
import {
  isAppGhAccountBinding,
  type GhAccountBinding
} from '../../../shared/github/accounts/account-binding'
import type { BotGithubIdentity } from '../../../shared/bots/bot-record-schemas'
import { createGhBoundAccountUnavailableError } from '../accounts/gh-bound-account-errors'
import { botsRootFolder } from '../../bots/bot-home'
import { hasAppEnvironment, getAppEnvironment } from '../../../shared/app-lifecycle/app-environment'
import { resolvePathEnvKey } from '../../pty/environment/windows-path-segment-merge'
import { readGithubAppCredentials } from './github-app-credentials'
import {
  APP_BOUND_GIT_ENV_MARKER,
  appBoundGitEnv,
  appGitConfigFile
} from './github-app-git-credential-env'

type AppBoundRepo = {
  path: string
  ghAccount?: GhAccountBinding
  /** The distro this project's git runs inside, when that is not the host's own git. */
  wslDistro?: string | null
}

/**
 * Orca's helper is a command on this host, and a distro's git cannot run it, so a bound project there would
 * push as the distro's own GitHub login. Refused by name instead of being discovered at push time.
 */
function assertAppBoundRepoNotWsl(repo: AppBoundRepo, binding: GhAccountBinding): void {
  if (!repo.wslDistro) {
    return
  }
  throw createGhBoundAccountUnavailableError(
    binding,
    `This project runs git inside the WSL distro ${repo.wslDistro}, where Orca’s credential helper cannot run, so a push would use that distro’s own GitHub login. Move the project off WSL, or clear this project’s GitHub account.`
  )
}

/**
 * Whether this repository expects git to act as its bound App.
 *
 * A repository bound to an App whose App is no longer connected fails here rather than pushing as the
 * user's login: that commit would carry a different author and a different account's permission.
 */
export async function isAppBoundGitRepo(repo: AppBoundRepo): Promise<boolean> {
  if (!repo.ghAccount || !isAppGhAccountBinding(repo.ghAccount)) {
    return false
  }
  assertAppBoundRepoNotWsl(repo, repo.ghAccount)
  if (await readGithubAppCredentials()) {
    return true
  }
  throw createGhBoundAccountUnavailableError(
    repo.ghAccount,
    'This project is bound to the GitHub App and no App is connected on this computer, so git cannot act as it. Connect the App in Settings › Bots, or clear this project’s GitHub account.'
  )
}

/** The child environment that makes this repository's git act as its bound App; undefined without one. */
export async function appBoundRepoGitEnv(
  repo: AppBoundRepo
): Promise<NodeJS.ProcessEnv | undefined> {
  return (await isAppBoundGitRepo(repo))
    ? appBoundGitEnv({ repoFolder: repo.path, baseEnv: withOrcaCliOnPath() })
    : undefined
}

/**
 * A git child does not get the CLI prepended the way a terminal does, and the helper has to be found.
 * The launcher's own directory only — the full helper reads the filesystem, and a push must not.
 */
function withOrcaCliOnPath(): NodeJS.ProcessEnv {
  const launcher = hasAppEnvironment() ? (getAppEnvironment().getCliLauncherPath?.() ?? null) : null
  if (!launcher) {
    return process.env
  }
  const binDir = dirname(launcher)
  const key = resolvePathEnvKey(process.env, process.platform)
  const inherited = (process.env[key] ?? '')
    .split(delimiter)
    .filter((entry) => entry.length > 0 && entry !== binDir)
  return {
    ...process.env,
    [key]: [binDir, ...inherited].join(delimiter),
    ORCA_CLI_COMMAND: launcher
  }
}

/**
 * The launch environment that makes a bot session's own `git` act as the App. A config file plus
 * `GIT_CONFIG_GLOBAL`, not `GIT_CONFIG_KEY_n`: agent CLIs scrub key/token names from the environment they
 * hand their commands, which would leave git a count with no keys and fail every command (#26594).
 *
 * Written even when no App is currently connected, so the push itself reports the stale binding rather
 * than the bot failing to start.
 */
export async function appBoundRepoGitLaunchEnv(input: {
  repo: AppBoundRepo
  botId: string
  /** This bot's own choice. `owner` outranks a project bound to the App: that is the point of the setting. */
  identity: BotGithubIdentity
  /** Who its commits are authored as, when it acts as the App. */
  author?: { name: string; email: string }
  baseEnv?: NodeJS.ProcessEnv
}): Promise<Record<string, string>> {
  if (input.identity === 'owner') {
    // A bot told to act as its owner must not commit or push as the App, whatever the project is bound to.
    return {}
  }
  const binding = input.repo.ghAccount
  // Acting as the App is the bot's choice, so an unbound project still gets it — but only when an App
  // exists: a launch that cannot produce a token is refused here rather than falling back to the owner.
  if ((!binding || isAppGhAccountBinding(binding)) && !(await readGithubAppCredentials())) {
    throw new Error(
      'This bot is set to act as the GitHub App, and no App is connected on this computer, so git cannot act as it. Connect the App in Settings › Bots, or set this bot to use your own GitHub account.'
    )
  }
  // A bot's own `gh` works over WSL; only its git cannot run the helper, so the push is refused, not the launch.
  if (input.repo.wslDistro) {
    return {}
  }
  const path = join(
    botsRootFolder(),
    '.git-config',
    input.botId,
    `${repoFolderKey(input.repo.path)}.gitconfig`
  )
  const text = appGitConfigFile({
    repoFolder: input.repo.path,
    ...(input.author ? { author: input.author } : {}),
    ...(input.baseEnv ? { baseEnv: input.baseEnv } : {})
  })
  await writeConfigIfChanged(path, text)
  // The marker is what makes `assertAppBoundPushUrl` check a push typed in a bot's terminal: without it a
  // remote that still resolves to the owner's SSH URL would push as the owner without a word.
  return { GIT_CONFIG_GLOBAL: path, [APP_BOUND_GIT_ENV_MARKER]: '1', ...authorEnv(input.author) }
}

/**
 * Who a commit is authored as, in the environment rather than the config: a checkout's own `.git/config`
 * sets a user and outranks any config file this host writes, while these outrank it.
 */
function authorEnv(author: { name: string; email: string } | undefined): Record<string, string> {
  if (!author) {
    return {}
  }
  return {
    GIT_AUTHOR_NAME: author.name,
    GIT_AUTHOR_EMAIL: author.email,
    GIT_COMMITTER_NAME: author.name,
    GIT_COMMITTER_EMAIL: author.email
  }
}

/**
 * A bot acting as the App in everything it does, rather than in one bound project: a session-wide config
 * whose helper asks the installation, so any repository it covers answers and any other is refused.
 */
export async function appBoundSessionGitEnv(input: {
  botId: string
  /** What the config's own comment names, so a stray file says whose it is. */
  label: string
  author?: { name: string; email: string }
}): Promise<Record<string, string>> {
  if (!(await readGithubAppCredentials())) {
    throw new Error(
      'This bot is set to act as the GitHub App, and no App is connected on this computer, so git cannot act as it. Connect the App in Settings › Bots, or set this bot to use your own GitHub account.'
    )
  }
  const path = join(botsRootFolder(), '.git-config', input.botId, 'session.gitconfig')
  const text = appGitConfigFile({
    repoFolder: input.label,
    asAnyRepo: true,
    ...(input.author ? { author: input.author } : {})
  })
  await writeConfigIfChanged(path, text)
  return { GIT_CONFIG_GLOBAL: path, [APP_BOUND_GIT_ENV_MARKER]: '1', ...authorEnv(input.author) }
}

/** One file per session or repository: written only when it changed, and never half-written. */
async function writeConfigIfChanged(path: string, text: string): Promise<void> {
  const existing = await readFile(path, 'utf8').catch(() => null)
  if (existing === text) {
    return
  }
  await mkdir(dirname(path), { recursive: true })
  // A session may already be running this file: write beside it and rename, never half a config.
  const staged = `${path}.${randomUUID()}.tmp`
  await writeFile(staged, text, { mode: 0o600 })
  await rename(staged, path)
}

/**
 * A stable filename per repository, so a relaunch rewrites one file instead of filling a directory.
 *
 * Why a hash of the whole path and not a tail: the readable part is the last sixty characters, so two
 * checkouts whose paths differ only earlier (`.../ws1/src/app` and `.../ws2/src/app`) produced one
 * file between them — the second silently rewrote the first's identity for a session already running.
 */
function repoFolderKey(repoFolder: string): string {
  const readable = repoFolder
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(-40)
  const digest = createHash('sha256').update(repoFolder).digest('hex').slice(0, 16)
  return `${readable || 'repo'}-${digest}`
}

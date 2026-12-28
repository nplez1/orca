// A repository bound to the App gets its bound identity in git too: Orca's own pushes and a bot's terminal
// both reach GitHub as `slug[bot]`. A repository bound to a user keeps the ambient git login untouched.
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { delimiter, dirname, join } from 'node:path'
import {
  isAppGhAccountBinding,
  type GhAccountBinding
} from '../../../shared/github/accounts/account-binding'
import { createGhBoundAccountUnavailableError } from '../accounts/gh-bound-account-errors'
import { botsRootFolder } from '../../bots/workspaces/bot-home'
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
 * One shape for every bot: the identity is the bot's, not a project's, so the config answers for whatever
 * repository git is in. A bound project still uses its own file for Orca's own pushes.
 */
export async function appBoundBotGitEnv(input: {
  botId: string
  /** What the config's own comment names, so a stray file says whose it is. */
  label: string
  /** Refused rather than degraded: `gh` acting as the App while git uses a distro's login is the split
   *  this setting exists to remove. */
  wslDistro?: string | null
  author?: { name: string; email: string }
  baseEnv?: NodeJS.ProcessEnv
}): Promise<Record<string, string>> {
  if (input.wslDistro) {
    throw new Error(
      `This bot acts as the GitHub App, and its git runs inside the WSL distro ${input.wslDistro}, where Orca’s credential helper cannot run, so its push would use that distro’s own GitHub login. Move the project off WSL, or set this bot to use your own GitHub account.`
    )
  }
  if (!(await readGithubAppCredentials())) {
    throw new Error(
      'This bot is set to act as the GitHub App, and no App is connected on this computer, so git cannot act as it. Connect the App in Settings › Bots, or set this bot to use your own GitHub account.'
    )
  }
  const path = join(botsRootFolder(), '.git-config', input.botId, 'session.gitconfig')
  const text = appGitConfigFile({
    repoFolder: input.label,
    asAnyRepo: true,
    ...(input.author ? { author: input.author } : {}),
    ...(input.baseEnv ? { baseEnv: input.baseEnv } : {})
  })
  await writeConfigIfChanged(path, text)
  // The marker is what makes Orca's own push check the URL it would use.
  return {
    GIT_CONFIG_GLOBAL: path,
    [APP_BOUND_GIT_ENV_MARKER]: '1',
    // fork-comment-ok: no prompt and no ssh — an owner's longer pushInsteadOf prefix beats any claim we make.
    GIT_TERMINAL_PROMPT: '0',
    GIT_SSH_COMMAND:
      'sh -c \'echo "this bot acts as its GitHub App, which cannot use ssh: point the remote at https://github.com" >&2; exit 128\'',
    ...authorEnv(input.author)
  }
}

/** fork-comment-ok: authorship in the environment, because a checkout's own `.git/config` outranks our file. */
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

// git acting as the bound GitHub App. The token is minted when git asks for one, not when the session
// starts, because an installation token lives an hour and a worktree can outlive it. No token reaches
// argv or the environment: git runs the credential helper, and the helper asks Orca for a fresh one.
import { homedir } from 'node:os'
import { join } from 'node:path'
import { quotePosixShellUnlessPlain } from '../../../shared/shell/launch/shell-argument-quoting'
import { getOrcaCliCommandNameForPlatform } from '../../../shared/cli/orca-cli-command-name'
import { GITHUB_APP_HOST } from './github-app-bound-token'

/** Marks the env `appBoundGitEnv` built, so the push site knows the URL rewrite has to be verified. */
export const APP_BOUND_GIT_ENV_MARKER = 'ORCA_GITHUB_APP_GIT'

/** The `orca` a child runs the helper with: the launcher when the app knows one, else the command name. */
function orcaCommand(env: NodeJS.ProcessEnv): string {
  const launcher = env.ORCA_CLI_COMMAND?.trim()
  return launcher || getOrcaCliCommandNameForPlatform(process.platform)
}

/** `!orca git-credential --repo <folder>`: git's shell form, so the helper gets `get`/`store`/`erase`. */
export function appGitCredentialHelper(
  repoFolder: string | null,
  env: NodeJS.ProcessEnv = process.env
): string {
  const cli = quotePosixShellUnlessPlain(orcaCommand(env))
  // No folder means "act as this host's App wherever git is": the installation decides which repositories
  // answer, which is what a bot working across repos needs.
  const flags =
    repoFolder === null
      ? '--as-app'
      : `--repo ${quotePosixShellUnlessPlain(singleLine(repoFolder))}`
  // git appends its operation *after* this string, so a function is what puts the subcommand first:
  // `orca git-credential get --as-app`, never `orca git-credential --as-app get`.
  return `!f() { ${cli} git-credential "$@" ${flags}; }; f`
}

/**
 * The remotes this rewrites: an SSH push would otherwise use the user's key, which is not the App.
 * `ssh.github.com:443` is github.com to git and to Orca, so a remote spelled that way is rewritten too.
 */
const APP_SSH_REMOTE_PREFIXES = [
  `git@${GITHUB_APP_HOST}:`,
  `git@ssh.${GITHUB_APP_HOST}:`,
  `ssh://git@${GITHUB_APP_HOST}/`,
  `ssh://git@${GITHUB_APP_HOST}:22/`,
  `ssh://git@ssh.${GITHUB_APP_HOST}/`,
  `ssh://git@ssh.${GITHUB_APP_HOST}:443/`
]

type GitConfigEntry = [key: string, value: string]

/** Without it git's request carries no repository, so the helper cannot tell which one is being pushed. */
const APP_CREDENTIAL_USE_HTTP_PATH: GitConfigEntry = [
  `credential.https://${GITHUB_APP_HOST}.useHttpPath`,
  'true'
]

/** Emptying `credential.helper` first is what stops a configured helper answering before Orca's. */
export function appGitConfigEntries(
  repoFolder: string,
  env: NodeJS.ProcessEnv = process.env
): GitConfigEntry[] {
  const url = `https://${GITHUB_APP_HOST}/`
  return [
    ['credential.helper', ''],
    ['credential.helper', appGitCredentialHelper(repoFolder, env)],
    APP_CREDENTIAL_USE_HTTP_PATH,
    ...APP_SSH_REMOTE_PREFIXES.map((prefix): GitConfigEntry => [`url.${url}.insteadOf`, prefix])
  ]
}

/** `env` with git's indexed-config protocol carrying the App's credential and URL rewrite. */
export function appBoundGitEnv(input: {
  repoFolder: string
  baseEnv?: NodeJS.ProcessEnv
}): NodeJS.ProcessEnv {
  const env = input.baseEnv ?? process.env
  const next = { ...env }
  // A caller's own indexed config cannot be merged with this one: git reads one count, and ours has to be it.
  for (const key of Object.keys(next)) {
    if (/^GIT_CONFIG_(?:COUNT|KEY_\d+|VALUE_\d+)$/.test(key)) {
      delete next[key]
    }
  }
  const entries = appGitConfigEntries(input.repoFolder, env)
  next.GIT_CONFIG_COUNT = String(entries.length)
  entries.forEach(([key, value], index) => {
    next[`GIT_CONFIG_KEY_${index}`] = key
    next[`GIT_CONFIG_VALUE_${index}`] = value
  })
  next.GIT_TERMINAL_PROMPT = '0'
  next[APP_BOUND_GIT_ENV_MARKER] = '1'
  return next
}

/** The App's git config as a file, for a session whose own environment may lose `GIT_CONFIG_KEY_n` names. */
export function appGitConfigFile(input: {
  repoFolder: string
  baseEnv?: NodeJS.ProcessEnv
  /** Who a commit is authored as. Absent keeps the owner's own identity, as before. */
  author?: { name: string; email: string }
  /** Act as the host's App for any repository the installation covers, not just this project. */
  asAnyRepo?: boolean
}): string {
  const env = input.baseEnv ?? process.env
  const globalConfigs = gitGlobalConfigCandidates(env)
  return [
    `# Orca: git acts as the GitHub App bound to ${singleLine(input.repoFolder)}`,
    '# The token is minted when git asks for one, never stored here.',
    ...(globalConfigs.length > 0
      ? ['[include]', ...globalConfigs.map((p) => `\tpath = ${configFileQuoted(p)}`)]
      : []),
    ...(input.author
      ? [
          '[user]',
          `\tname = ${singleLine(input.author.name)}`,
          `\temail = ${singleLine(input.author.email)}`,
          // The owner's included config may sign by default; a bot's commit must not carry their key.
          '[commit]',
          '\tgpgsign = false'
        ]
      : []),
    // Scoped to this host: an unscoped reset would take the owner's helpers away from GitLab, GHE and
    // every other host this session might push to.
    `[credential "https://${GITHUB_APP_HOST}"]`,
    '\thelper =',
    `\thelper = ${configFileQuoted(appGitCredentialHelper(input.asAnyRepo ? null : input.repoFolder, env))}`,
    `\tuseHttpPath = ${APP_CREDENTIAL_USE_HTTP_PATH[1]}`,
    `[url "https://${GITHUB_APP_HOST}/"]`,
    ...APP_SSH_REMOTE_PREFIXES.map((prefix) => `\tinsteadOf = ${prefix}`),
    // A push rewrite of the owner's own (pushInsteadOf, or a Host alias) outranks insteadOf and would send
    // the push over their SSH key, so the same prefixes are claimed for pushes here — later in the file, and
    // the later definition wins.
    ...APP_SSH_REMOTE_PREFIXES.map((prefix) => `\tpushInsteadOf = ${prefix}`),
    ''
  ].join('\n')
}

/**
 * The global config files git would have read, so replacing them through `GIT_CONFIG_GLOBAL` does not
 * quietly drop the user's own settings. `GIT_CONFIG_GLOBAL` may be set to `NUL`/`/dev/null` to disable them.
 */
function gitGlobalConfigCandidates(env: NodeJS.ProcessEnv): string[] {
  const explicit = env.GIT_CONFIG_GLOBAL?.trim()
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir()
  if (explicit) {
    return /^(?:\/dev\/null|nul)$/i.test(explicit) ? [] : [explicit]
  }
  const xdg = env.XDG_CONFIG_HOME?.trim() || join(home, '.config')
  return [join(xdg, 'git', 'config'), join(home, '.gitconfig')]
}

/** A config file is line-oriented: a folder with a newline would end the directive, or the header comment. */
function singleLine(value: string): string {
  return value.replace(/[\r\n]+/g, '')
}

const WINDOWS_PATH = /^[A-Za-z]:[\\/]|^\\\\/

/** A config-file value: double-quoted, with the escapes git's own reader understands. */
function configFileQuoted(value: string): string {
  // git runs the helper through a POSIX shell, so only a Windows path needs its separators translated.
  const text = WINDOWS_PATH.test(value) ? value.replace(/\\/g, '/') : value
  return `"${text.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

import { HOME_DIRECTORY_NAME, LEGACY_HOME_DIRECTORY_NAME } from '../../../app-directory-names'

/** Orca's Claude status hooks as a plugin folder, for a Claude whose config folder has no Orca hooks. */
export const CLAUDE_HOOK_PLUGIN_DIR_ENV = 'ORCA_CLAUDE_HOOK_PLUGIN_DIR'

export const CLAUDE_HOOK_PLUGIN_NAME = 'orca-status-hooks'

// Base64 of `$ProgressPreference=`, which every Orca -EncodedCommand hook starts with.
const ORCA_ENCODED_HOOK_LEAD = 'JABQAHIAbwBnAHIAZQBzAHMAUAByAGUAZgBlAHIAZQBuAGMAZQA9'

// Why derived from the shared names and not `.orca`: this build's home child is `.orca-np`, a
// character longer, so a pattern pinned to the official name misses the runtime-home command this
// build itself writes. Both names are kept so one settings file may hold either install's hooks.
const HOME_DIRECTORY_NAMES = [HOME_DIRECTORY_NAME, LEGACY_HOME_DIRECTORY_NAME]
const HOME_DIRECTORY_PATTERN = HOME_DIRECTORY_NAMES.map((name) =>
  name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
).join('|')

/** Matches any Orca-managed hook command in a settings file: script paths with either separator (JSON-escaped), the native .exe, encoded PowerShell.
 * Orca's statusLine must not match: it shares the script folder, and its command embeds an encoded branch run from `${SYSTEMROOT-}/System32`. */
// Why a plain group and not `(?:…)`: this string is also run through `grep -sE` by the bash/zsh
// `claude` wrapper (claude-shell-function.ts), which rejects `(?:` outright — silently under -s, so the
// guard would read "no Orca hooks" and add them a second time.
export const CLAUDE_MANAGED_HOOK_COMMAND_PATTERN = String.raw`(${HOME_DIRECTORY_PATTERN}).{1,2}agent-hooks.{1,2}claude-hook\.|orca-agent-hook\.exe|[^}]/System32/[^}]*-EncodedCommand ${ORCA_ENCODED_HOOK_LEAD}`

/** The same rule for findstr, which has no alternation or `{1,2}`. */
export const CLAUDE_MANAGED_HOOK_FINDSTR_PATTERNS = [
  ...HOME_DIRECTORY_NAMES.flatMap((name) => {
    const prefix = `[.]${name.replace(/^\./, '')}`
    return [`${prefix}.agent-hooks.claude-hook[.]`, `${prefix}..agent-hooks..claude-hook[.]`]
  }),
  'orca-agent-hook[.]exe',
  `[^}]/System32/[^}]*-EncodedCommand ${ORCA_ENCODED_HOOK_LEAD}`
]

import {
  isCompatibilityCliCommand,
  isCompatibilityWindowsCommand,
  type CompatibilityCliCommand,
  type CompatibilityWindowsCommand
} from '../../../shared/orchestration-compatibility-cli-commands'
import { basename } from 'node:path'
import { isOrcaDevProfile } from '#shared/cli/orca-dev-profile'
import { RuntimeClientError } from '../../runtime/connection/types'

// A packaged launcher and a shared tool process publish ORCA_CLI_COMMAND as their executable's path.
function compatibilityCommand(raw: string | undefined): CompatibilityCliCommand | undefined {
  const name = basename((raw ?? '').trim().replaceAll('\\', '/'))
    .replace(/\.(exe|cmd)$/i, '')
    .toLowerCase()
  return isCompatibilityCliCommand(name) ? name : undefined
}

export function resolveCompatibilityCliCommand(): CompatibilityCliCommand {
  return compatibilityCommand(process.env.ORCA_CLI_COMMAND) ?? 'orca-np'
}

export function resolvePackagedWindowsCompatibilityCommand():
  | CompatibilityWindowsCommand
  | undefined {
  if (process.env.ORCA_WINDOWS_PACKAGED_CLI_LAUNCHER !== '1') {
    return undefined
  }
  const command = compatibilityCommand(process.env.ORCA_CLI_COMMAND)
  if (command && isCompatibilityWindowsCommand(command)) {
    return command
  }
  throw new RuntimeClientError(
    'invalid_argument',
    'The packaged Orca launcher did not provide a valid resume command. No question was created.'
  )
}

/** Params for one retry without the peer-CLI names, when the peer refused them.
 *
 *  A host built before the Orca NP rename — and upstream Orca — validates these against the
 *  closed set `orca | orca-ide | orca-dev`, so a call carrying `orca-np` comes back as invalid
 *  params and the whole check or ask fails. The param schema is validated before any handler
 *  runs, so the same call without the fields is the answer those hosts do accept; retrying it
 *  degrades the resume command they render to their own default instead of losing the call.
 *
 *  Only `invalid_argument` qualifies, and only when the request carried one of the fields: a
 *  failure the handler raised itself repeats, and this returns null so the caller rethrows it. */
export function compatibilityCommandFallbackParams(
  error: unknown,
  params: unknown
): Record<string, unknown> | null {
  if (!(error instanceof RuntimeClientError) || error.code !== 'invalid_argument') {
    return null
  }
  if (!isRecord(params)) {
    return null
  }
  if (!('compatibilityCliCommand' in params) && !('compatibilityWindowsCommand' in params)) {
    return null
  }
  const { compatibilityCliCommand: _cli, compatibilityWindowsCommand: _windows, ...rest } = params
  void _cli
  void _windows
  return rest
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export async function flushOrchestrationStdout(): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    process.stdout.write('', (error) => {
      if (error) {
        reject(error)
      } else {
        resolve()
      }
    })
  })
}

export function isDevCliInvocation(): boolean {
  return (
    process.env.ORCA_DEV_CLI_INVOCATION === '1' ||
    isOrcaDevProfile(process.env) ||
    (process.env.ORCA_USER_DATA_PATH?.includes('orca-np-dev') ?? false)
  )
}

// Linux desktop installs the app CLI as `orca-ide` (GNOME's screen reader owns `orca`), while
// Orca terminals advertise their shim via ORCA_CLI_COMMAND, dev launchers are `orca-dev`, and
// SSH/headless Node CLIs stay `orca`.
export function resolveInvokedCliCommand(): string {
  if (process.platform !== 'linux') {
    return 'orca'
  }
  const configured = process.env.ORCA_CLI_COMMAND?.trim()
  if (configured) {
    return basename(configured)
  }
  if (isDevCliInvocation()) {
    return 'orca-dev'
  }
  return process.env.ELECTRON_RUN_AS_NODE === '1' ? 'orca-ide' : 'orca'
}

// Command lines only: leaves `name:orca`, paths, `orca://`, `orca-ide` and quoted `orca` names intact.
const CLI_COMMAND_WORD = /(^|[\s`(])orca(?=\s|$)/gm
// Skip whole quoted flag values (e.g. `--environment 'run orca dev'`) so no alternative rewrites inside them.
const NEXT_STEP_CLI_COMMAND_SEGMENT =
  /((?:^|[\s(`])--?[a-zA-Z0-9][-\w]*[=\s](?:'(?:[^']|'\\'')*'|"(?:[^"\\]|\\.)*"))|(^|[`$']\s*|\b(?:Run|run)\s+)orca(?=\s|$)/gm

export function withInvokedCliCommand(text: string): string {
  const command = resolveInvokedCliCommand()
  return command === 'orca'
    ? text
    : text.replace(CLI_COMMAND_WORD, (_match, prefix: string) => `${prefix}${command}`)
}

export function withInvokedCliCommandInNextStep(text: string): string {
  const command = resolveInvokedCliCommand()
  return command === 'orca'
    ? text
    : text.replace(
        NEXT_STEP_CLI_COMMAND_SEGMENT,
        (match, flagValue: string | undefined, prefix: string | undefined) =>
          flagValue !== undefined ? match : `${prefix ?? ''}${command}`
      )
}

export function withInvokedCliCommandInErrorData(data: unknown): unknown {
  if (!data || typeof data !== 'object' || !('nextSteps' in data)) {
    return data
  }
  const rawSteps = (data as { nextSteps?: unknown }).nextSteps
  if (!Array.isArray(rawSteps)) {
    return data
  }
  return {
    ...data,
    nextSteps: rawSteps.map((step) =>
      typeof step === 'string' ? withInvokedCliCommandInNextStep(step) : step
    )
  }
}

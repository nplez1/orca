// A precheck: the gate an automation runs before it launches, through the shared command runner.
import type { ChildProcess } from 'node:child_process'
import type { AutomationPrecheck } from '../../../shared/automations/automation-definition'
import type { AutomationPrecheckResult } from '../../../shared/automations/history/automation-run'
import {
  failedCommandResult,
  runHostCommand,
  type HostCommandRun,
  type HostCommandTarget
} from './command-runner'
import { killLocalCommandProcessTree } from './command-process-tree-kill'
import { resolveHookCommand } from '../../workspace-hooks/windows-hook-command'
import { errorMessage } from '../../../shared/errors/error-message'

/** Every precheck runs plainly, and names itself in a timeout message. */
const PRECHECK_RUN = {
  shell: 'plain',
  label: 'Precheck',
  killSite: 'automation-precheck-timeout'
} as const satisfies Omit<HostCommandRun, 'command'>

export function failedPrecheckResult(
  precheck: AutomationPrecheck,
  startedAt: number,
  error: string
): AutomationPrecheckResult {
  return failedCommandResult({ ...PRECHECK_RUN, command: precheck }, startedAt, error)
}

export function killLocalPrecheckProcessTree(
  child: ChildProcess
): ReturnType<typeof setTimeout> | null {
  return killLocalCommandProcessTree(child, PRECHECK_RUN.killSite)
}

/** The Windows branch alone, for callers that qualify a precheck child on win32 only. */
export function killWindowsPrecheckProcessTree(child: ChildProcess): void {
  killLocalCommandProcessTree(child, PRECHECK_RUN.killSite)
}

export async function runAutomationPrecheck(args: {
  precheck: AutomationPrecheck
  target: HostCommandTarget
  signal?: AbortSignal
}): Promise<AutomationPrecheckResult> {
  if (args.target.type !== 'local') {
    return await runHostCommand(
      { ...PRECHECK_RUN, command: args.precheck, signal: args.signal },
      args.target
    )
  }
  const startedAt = Date.now()
  try {
    // fork-comment-ok: Windows cmd /c stops at the first line break; the runner script runs every line.
    const runner = await resolveHookCommand(args.precheck.command, { failFast: false })
    try {
      return await runHostCommand(
        {
          ...PRECHECK_RUN,
          command: { ...args.precheck, command: runner.command },
          signal: args.signal
        },
        args.target
      )
    } finally {
      await runner.cleanup?.()
    }
  } catch (error) {
    return failedPrecheckResult(args.precheck, startedAt, errorMessage(error))
  }
}

// A precheck: the gate an automation runs before it launches, through the shared command runner.
import type { ChildProcess } from 'node:child_process'
import { childProcessHasExited } from '@orca/process-host/process-tree-termination'
import type { AutomationPrecheck } from '../../../shared/automations/automation-definition'
import type { AutomationPrecheckResult } from '../../../shared/automations/history/automation-run'
import {
  failedCommandResult,
  runHostCommand,
  type HostCommandRun,
  type HostCommandTarget
} from './command-runner'
import { killLocalCommandProcessTree } from './command-process-tree-kill'
import { terminateWindowsProcessTree } from '../../pty/process-retirement/windows-process-tree-kill'
import { resolveHookCommand } from '../../workspace-hooks/windows-hook-command'
import { errorMessage } from '../../../shared/errors/error-message'
import { isHostShuttingDown, onHostShutdown } from '../../host/host-shutdown-state'
import { AutomationDispatchCancelledError } from './automation-dispatch-cancelled-error'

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
  // An exited root's pid may be reused before close; only the handle kill is safe then.
  if (!child.pid || childProcessHasExited(child)) {
    child.kill()
    return
  }
  // Shell prechecks can leave descendants running after the root exits.
  void terminateWindowsProcessTree(child.pid, {
    site: 'automation-precheck-timeout',
    timeoutMs: 30_000
  }).then((ended) => {
    if (!ended) {
      child.kill()
    }
  })
}

function localPrecheckSignal(caller?: AbortSignal): {
  signal: AbortSignal | undefined
  release: () => void
} {
  if (process.platform === 'win32') {
    return { signal: caller, release: () => {} }
  }
  const shutdown = new AbortController()
  if (isHostShuttingDown()) {
    shutdown.abort()
    return {
      signal: caller ? AbortSignal.any([caller, shutdown.signal]) : shutdown.signal,
      release: () => {}
    }
  }
  const unsubscribe = onHostShutdown(() => shutdown.abort())
  return {
    signal: caller ? AbortSignal.any([caller, shutdown.signal]) : shutdown.signal,
    release: unsubscribe
  }
}

export async function runAutomationPrecheck(args: {
  precheck: AutomationPrecheck
  target: HostCommandTarget
  signal?: AbortSignal
  env?: Readonly<Record<string, string>>
}): Promise<AutomationPrecheckResult> {
  if (args.target.type !== 'local') {
    return await runHostCommand(
      {
        ...PRECHECK_RUN,
        command: args.precheck,
        signal: args.signal,
        ...(args.env ? { env: args.env } : {})
      },
      args.target
    )
  }
  const startedAt = Date.now()
  const localSignal = localPrecheckSignal(args.signal)
  let result: AutomationPrecheckResult
  try {
    // fork-comment-ok: Windows cmd /c stops at the first line break; the runner script runs every line.
    const runner = await resolveHookCommand(args.precheck.command, { failFast: false })
    try {
      result = await runHostCommand(
        {
          ...PRECHECK_RUN,
          command: { ...args.precheck, command: runner.command },
          signal: localSignal.signal,
          ...(args.env ? { env: args.env } : {})
        },
        args.target
      )
    } finally {
      await runner.cleanup?.()
    }
  } catch (error) {
    result = failedPrecheckResult(args.precheck, startedAt, errorMessage(error))
  } finally {
    localSignal.release()
  }
  if (process.platform !== 'win32' && isHostShuttingDown()) {
    // Leave the interrupted run for restart recovery instead of recording a precheck skip.
    throw new AutomationDispatchCancelledError('Orca stopped before this automation could launch.')
  }
  return result
}

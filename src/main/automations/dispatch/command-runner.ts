// One shell command on a host: a local spawn or an SSH channel, with a timeout, a tree kill, and a
// tail-truncated capture. Prechecks and command automations both run through it.
import type { ChildProcess } from 'node:child_process'
import { createOutputSink } from '@orca/process-host/bounded-output-sink'
import { createPosixGroupTermination } from '@orca/process-host/posix-group-termination'
import { spawnProcess } from '@orca/process-host'
import type { ClientChannel } from 'ssh2'
import type { AutomationPrecheckResult } from '../../../shared/automations/history/automation-run'
import { MAX_AUTOMATION_PRECHECK_OUTPUT_CHARS } from '../../../shared/automations/launch/automation-precheck'
import { getSshConnectionManager } from '../../ssh/targets/ssh-target-registry'
import { errorMessage } from '../../../shared/errors/error-message'
import { remoteCommandLine } from './remote-command-line'
import { applyHostHookOrcaCliEnv } from '../../workspace-hooks/hook-orca-cli-env'
import { killLocalCommandProcessTree, type HostCommandKillSite } from './command-process-tree-kill'
import { decodeWindowsShellOutput } from '../../windows/windows-shell-output-decoding'

/** A command as it is stored: one shell string and its own deadline. */
export type HostCommand = {
  command: string
  timeoutSeconds: number
}

/** `login` runs it through the host's login shell, so ~/.zshenv and ~/.zprofile apply. */
export type HostCommandShell = 'plain' | 'login'

export type HostCommandTarget =
  | {
      type: 'local'
      cwd: string
    }
  | {
      type: 'ssh'
      cwd: string
      connectionId: string
    }

/** The capture a run stores; a precheck's own record is the same shape. */
export type HostCommandResult = AutomationPrecheckResult

export type HostCommandRun = {
  command: HostCommand
  /** Absent is `plain`: the shell a precheck has always used. */
  shell?: HostCommandShell
  /** Names the command in a timeout message, as in "Precheck timed out after 60s." */
  label: string
  killSite: HostCommandKillSite
  /** Aborting kills the command as a timeout would. */
  signal?: AbortSignal
  /** Extra environment for a local command (bot automation prechecks). */
  env?: Readonly<Record<string, string>>
}

type TailBuffer = {
  content: string
  truncated: boolean
}

function appendTail(buffer: TailBuffer, chunk: string): TailBuffer {
  const content = `${buffer.content}${chunk}`
  if (content.length <= MAX_AUTOMATION_PRECHECK_OUTPUT_CHARS) {
    return { ...buffer, content }
  }
  return {
    content: content.slice(-MAX_AUTOMATION_PRECHECK_OUTPUT_CHARS),
    truncated: true
  }
}

/** Four bytes per character keeps enough raw output to fill the character cap after decoding. */
const MAX_COMMAND_OUTPUT_BYTES = MAX_AUTOMATION_PRECHECK_OUTPUT_CHARS * 4

type CommandOutputSink = ReturnType<typeof createOutputSink>

/** Decode once at the end so characters split across chunks survive and cmd.exe messages can use its code page. */
function decodeByteTail(sink: CommandOutputSink, decode: (bytes: Buffer) => string): TailBuffer {
  const bytes = sink.buffer()
  const truncated = sink.truncated()
  let start = 0
  // Drop the rest of a UTF-8 character the cut split, or its whole line would fail UTF-8 and decode as OEM.
  while (truncated && start < 3 && (bytes[start] & 0xc0) === 0x80) {
    start++
  }
  return appendTail({ content: '', truncated }, decode(bytes.subarray(start)))
}

const decodeUtf8 = (bytes: Buffer): string => bytes.toString('utf8')

const timeoutMessage = (run: HostCommandRun): string =>
  `${run.label} timed out after ${run.command.timeoutSeconds}s.`
const stoppedMessage = (run: HostCommandRun): string =>
  `${run.label} was stopped before it finished.`

function createCommandResult(
  run: HostCommandRun,
  args: {
    startedAt: number
    stdout: TailBuffer
    stderr: TailBuffer
    exitCode: number | null
    timedOut: boolean
    error: string | null
  }
): HostCommandResult {
  const completedAt = Date.now()
  return {
    command: run.command.command,
    exitCode: args.exitCode,
    timedOut: args.timedOut,
    durationMs: Math.max(0, completedAt - args.startedAt),
    stdout: args.stdout.content,
    stderr: args.stderr.content,
    stdoutTruncated: args.stdout.truncated,
    stderrTruncated: args.stderr.truncated,
    error: args.error,
    startedAt: args.startedAt,
    completedAt
  }
}

/** A command that never started: the host refused it, or no channel could be opened. */
export function failedCommandResult(
  run: HostCommandRun,
  startedAt: number,
  error: string
): HostCommandResult {
  return createCommandResult(run, {
    startedAt,
    stdout: { content: '', truncated: false },
    stderr: { content: '', truncated: false },
    exitCode: null,
    timedOut: false,
    error
  })
}

/** The local spawn for a shell mode; Windows has no login shell, so it always spawns plainly. */
function spawnLocalCommand(
  run: HostCommandRun,
  target: Extract<HostCommandTarget, { type: 'local' }>
): ChildProcess {
  const { command } = run.command
  const childEnv = { ...process.env, ...run.env }
  applyHostHookOrcaCliEnv(childEnv)
  const options = { cwd: target.cwd, env: childEnv }
  if (process.platform === 'win32') {
    // cmd needs the line verbatim; it does not understand Node's argument escaping.
    return spawnProcess({
      ...options,
      program: process.env.ComSpec || 'cmd.exe',
      args: ['/d', '/s', '/c', `"${command}"`],
      // Why ignore: nothing writes precheck input, and an open stdin pipe hangs commands that read to EOF.
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsVerbatimArguments: true
    })
  }
  const login = run.shell === 'login'
  return spawnProcess({
    ...options,
    program: login ? process.env.SHELL || '/bin/sh' : '/bin/sh',
    args: [login ? '-lc' : '-c', command],
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true
  })
}

function runLocalCommand(
  run: HostCommandRun,
  target: Extract<HostCommandTarget, { type: 'local' }>
): Promise<HostCommandResult> {
  const startedAt = Date.now()
  const timeoutMs = run.command.timeoutSeconds * 1000
  if (run.signal?.aborted) {
    return Promise.resolve(failedCommandResult(run, startedAt, stoppedMessage(run)))
  }
  return new Promise((resolve) => {
    const stdoutSink = createOutputSink(MAX_COMMAND_OUTPUT_BYTES, 'tail')
    const stderrSink = createOutputSink(MAX_COMMAND_OUTPUT_BYTES, 'tail')
    let timedOut = false
    let stopped = false
    let settled = false
    let timeout: ReturnType<typeof setTimeout> | null = null
    let forceKillTimer: ReturnType<typeof setTimeout> | null = null

    const child = spawnLocalCommand(run, target)
    const posixGroup =
      process.platform === 'win32' ? null : createPosixGroupTermination(child, () => undefined)

    const abort = (): void => {
      stopped = true
      if (timeout) {
        clearTimeout(timeout)
        timeout = null
      }
      forceKillTimer ??= killLocalCommandProcessTree(child, run.killSite)
    }
    run.signal?.addEventListener('abort', abort, { once: true })

    const settle = (exitCode: number | null, error: string | null): void => {
      if (settled) {
        return
      }
      settled = true
      run.signal?.removeEventListener('abort', abort)
      if (timeout) {
        clearTimeout(timeout)
        timeout = null
      }
      if (forceKillTimer) {
        clearTimeout(forceKillTimer)
        forceKillTimer = null
      }
      resolve(
        createCommandResult(run, {
          startedAt,
          stdout: decodeByteTail(stdoutSink, decodeWindowsShellOutput),
          stderr: decodeByteTail(stderrSink, decodeWindowsShellOutput),
          exitCode,
          timedOut,
          error
        })
      )
    }

    // Why: close can come before SIGKILL reaches a member that ignored SIGTERM, or never while a
    // descendant the kill cannot reach holds the pipes, so a timed-out command settles on its kill.
    const settleTimedOut = (): void => {
      child.stdout?.destroy()
      child.stderr?.destroy()
      settle(null, timeoutMessage(run))
    }

    timeout = setTimeout(() => {
      timedOut = true
      if (posixGroup) {
        void posixGroup.stop().then(settleTimedOut)
        return
      }
      forceKillTimer = killLocalCommandProcessTree(child, run.killSite)
      settleTimedOut()
    }, timeoutMs)

    child.stdout?.on('data', stdoutSink.write)
    child.stderr?.on('data', stderrSink.write)
    child.on('error', (error) => {
      settle(null, error.message)
    })
    child.on('close', (code) => {
      // A timed-out command settles on its kill, never on close.
      if (timedOut) {
        posixGroup?.close()
        return
      }
      settle(
        stopped || typeof code !== 'number' ? null : code,
        stopped ? stoppedMessage(run) : null
      )
    })
  })
}

function runSshChannelCommand(
  run: HostCommandRun,
  args: { channel: ClientChannel; startedAt: number }
): Promise<HostCommandResult> {
  const { channel, startedAt } = args
  const timeoutMs = run.command.timeoutSeconds * 1000
  return new Promise((resolve) => {
    const stdout = createOutputSink(MAX_COMMAND_OUTPUT_BYTES, 'tail')
    const stderr = createOutputSink(MAX_COMMAND_OUTPUT_BYTES, 'tail')
    let exitCode: number | null = null
    let timedOut = false
    let stopped = false
    let settled = false
    let timeout: ReturnType<typeof setTimeout> | null = null

    const abort = (): void => {
      stopped = true
      settle(null, errorMessage(run.signal?.reason))
      channel.close()
    }

    const settle = (exitCode: number | null, error: string | null): void => {
      if (settled) {
        return
      }
      settled = true
      run.signal?.removeEventListener('abort', abort)
      if (timeout) {
        clearTimeout(timeout)
        timeout = null
      }
      const [out, err] = [decodeByteTail(stdout, decodeUtf8), decodeByteTail(stderr, decodeUtf8)]
      resolve(
        createCommandResult(run, { startedAt, stdout: out, stderr: err, exitCode, timedOut, error })
      )
    }

    timeout = setTimeout(() => {
      timedOut = true
      // Why before closing: a stalled peer may never acknowledge close, so waiting for its close
      // event would lose the timeout result to the outer dispatch deadline.
      settle(null, timeoutMessage(run))
      channel.close()
    }, timeoutMs)
    run.signal?.addEventListener('abort', abort, { once: true })

    const fail = (error: Error): void => settle(null, error.message)
    channel.on('error', fail)
    channel.stderr.on('error', fail)
    channel.on('data', stdout.write)
    channel.stderr.on('data', stderr.write)
    channel.on('exit', (code: number | null) => {
      exitCode = typeof code === 'number' ? code : null
    })
    channel.on('close', (code?: number | null) => {
      if (typeof code === 'number') {
        exitCode = code
      }
      const error = timedOut ? timeoutMessage(run) : stopped ? stoppedMessage(run) : null
      settle(exitCode, error)
    })
    // Stopped while the channel was opening; its listeners are attached by now.
    if (run.signal?.aborted) {
      abort()
    }
  })
}

async function runSshCommand(
  run: HostCommandRun,
  target: Extract<HostCommandTarget, { type: 'ssh' }>
): Promise<HostCommandResult> {
  const startedAt = Date.now()
  const manager = getSshConnectionManager()
  const connection = manager?.getConnection(target.connectionId)
  if (!connection || connection.getState().status !== 'connected') {
    return failedCommandResult(run, startedAt, 'SSH target is not connected.')
  }
  try {
    const channel = await connection.execWithClosedStdin(remoteCommandLine(run, target), {
      signal: run.signal
    })
    return await runSshChannelCommand(run, { channel, startedAt })
  } catch (error) {
    return failedCommandResult(run, startedAt, errorMessage(error))
  }
}

/** Runs one command on its host and resolves with the capture, never throwing for a failed command. */
export async function runHostCommand(
  run: HostCommandRun,
  target: HostCommandTarget
): Promise<HostCommandResult> {
  if (target.type === 'ssh') {
    return await runSshCommand(run, target)
  }
  return await runLocalCommand(run, target)
}

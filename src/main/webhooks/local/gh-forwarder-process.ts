// How a forwarder is actually run: the one place that knows `gh`'s argv, its readiness line, its
// stderr, and how to stop the process group `gh` forks the extension into.
import { spawnProcess } from '@orca/process-host'
import {
  forceTerminateProcessTree,
  signalProcessTree
} from '@orca/process-host/process-tree-termination'
import { ghExecFileAsync } from '../../git/command-runner/hosted-cli/gh-exec-file'
import { extractExecError } from '../../git/command-runner/process-capture/exec-error'
import { GH_FORWARD_EVENTS } from './gh-forward-event-rules'

/** Past this, a SIGTERM that did not take is followed by SIGKILL: `gh` may be wedged on a socket. */
export const KILL_GRACE_MS = 3_000
/** `gh webhook` prints this once it is streaming; before it, a spawned child is only "starting". */
const READY_LINE = /forwarding .*events|listening for .*events/i
const STDERR_MAX = 4_000
const EXTENSION_INSTALL_TIMEOUT_MS = 120_000

/** A running `gh webhook forward`, as the supervisor drives it. */
export type GhForwarderChild = {
  /** Called once when it ends by itself; a killed one is not waited on. */
  onExit: (listener: (detail: { code: number | null; stderr: string | null }) => void) => void
  /** The child says it is streaming: `running` means this, never that a spawn returned. */
  onReady?: (listener: () => void) => void
  /** Its pid, for diagnostics and for waiting on its process group in a test. */
  pid?: number
  kill: () => void
}

/** `url` is handed over so a child can redact it from what it reports; see `spawnGhWebhookForward`. */
export type GhForwarderSpawn = (repo: string, url: string) => GhForwarderChild

/** The relay hook `gh webhook forward` creates; every computer's forwarder uses this same URL. */
const GH_WEBHOOK_RELAY_URL = 'https://webhook-forwarder.github.com/hook'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/** One row of `repos/:repo/hooks` when it is the forwarder relay hook, else null. */
function relayHookIdOf(row: unknown): number | null {
  if (!isRecord(row) || typeof row.id !== 'number') {
    return null
  }
  return isRecord(row.config) && row.config.url === GH_WEBHOOK_RELAY_URL ? row.id : null
}

/**
 * This repo's relay hook id, or null. Read after a forwarder says it is streaming, because only then
 * did the extension create the hook and only that id is this host's to delete: GitHub allows one
 * forwarder per repository, so an id found earlier may belong to another computer.
 */
export async function forwarderHookId(repo: string): Promise<number | null> {
  try {
    // `--slurp`, because a paginated read past GitHub's page size is several arrays run together on
    // stdout, which no JSON.parse takes: the catch below would then switch recovery off, silently.
    const { stdout } = await ghExecFileAsync(
      ['api', `repos/${repo}/hooks`, '--paginate', '--slurp'],
      { timeout: 20_000 }
    )
    const pages: unknown = JSON.parse(stdout)
    const ids = (Array.isArray(pages) ? pages : [])
      .flatMap((page) => (Array.isArray(page) ? page : [page]))
      .flatMap((row) => {
        const id = relayHookIdOf(row)
        return id === null ? [] : [id]
      })
    return ids[0] ?? null
  } catch (error) {
    console.warn("[webhooks] could not read this repo's hooks", error)
    return null
  }
}

/** Deletes one hook by id, never another computer's. True when gh said it went. */
export async function deleteGhWebhook(repo: string, hookId: number): Promise<boolean> {
  try {
    await ghExecFileAsync(['api', '-X', 'DELETE', `repos/${repo}/hooks/${String(hookId)}`], {
      timeout: 20_000
    })
    return true
  } catch (error) {
    // Already gone counts as deleted: a retry would otherwise chase a hook that is not there, and the
    // next duplicate would look like another computer's. gh's answer is on stderr; the message of an
    // exec failure is the argv, which never carries the status.
    if (/HTTP 404/.test(extractExecError(error).stderr)) {
      return true
    }
    console.warn("[webhooks] could not delete this host's leftover hook", error)
    return false
  }
}

export async function ensureGhWebhookExtension(): Promise<boolean> {
  try {
    const { stdout } = await ghExecFileAsync(['extension', 'list'], { timeout: 20_000 })
    if (listsGhWebhook(stdout)) {
      return true
    }
    await ghExecFileAsync(['extension', 'install', 'cli/gh-webhook'], {
      timeout: EXTENSION_INSTALL_TIMEOUT_MS
    })
    return true
  } catch (error) {
    console.warn('[webhooks] could not install the gh-webhook extension', error)
    return false
  }
}

/** Installed as `gh-webhook`, whatever owner: the name column, which gh prints as `gh webhook`. */
export function listsGhWebhook(listing: string): boolean {
  return listing.split('\n').some((line) => {
    const name = line.includes('\t')
      ? line.split('\t')[0]
      : line.trim().split(/\s+/).slice(0, 2).join(' ')
    return (name ?? '').trim().toLowerCase().replace(/\s+/g, '-') === 'gh-webhook'
  })
}

/** The ingress's own URL, taken out of anything a child says before it reaches a panel or a client. */
function redact(text: string, url: string): string {
  return text.split(url).join('--url=<redacted>')
}

/**
 * The real forwarder: one process per repo, streaming the curated event set into this host's ingress.
 * `detached` gives it a POSIX process group, because `gh` runs the extension as a child and killing the
 * parent alone leaves the forwarder posting; output is read only to say why it stopped, which is how it
 * reports readiness too.
 */
export function spawnGhWebhookForward(repo: string, url: string): GhForwarderChild {
  const child = spawnProcess({
    program: 'gh',
    args: [
      'webhook',
      'forward',
      `--repo=${repo}`,
      `--events=${GH_FORWARD_EVENTS.join(',')}`,
      `--url=${url}`
    ],
    // stdout is piped as well as stderr: the extension's readiness line names which stream it uses,
    // and this host must not depend on that answer.
    stdio: ['ignore', 'pipe', 'pipe'],
    // POSIX needs its own group so the kill reaches the extension `gh` runs; on Windows that would
    // drop the child's console hiding and libuv's kill-on-parent-exit, so it stays attached there.
    detached: process.platform !== 'win32',
    env: {
      ...process.env,
      GH_PROMPT_DISABLED: '1',
      GH_TELEMETRY: process.env.GH_TELEMETRY ?? 'false'
    }
  })
  let stderr = ''
  const exits: ((detail: { code: number | null; stderr: string | null }) => void)[] = []
  const readies: (() => void)[] = []
  let ended = false
  // A consumer that registers `onReady` after the line already arrived still hears it: the streams are
  // read asynchronously, so the order is the extension's, not ours.
  let readySeen = false
  /** The bytes readiness is judged on, from both streams; separate from the stderr tail kept for detail. */
  let readyTail = ''
  const noteForReadiness = (text: string): void => {
    readyTail = `${readyTail}${text}`.slice(-STDERR_MAX)
    // Read line by line: a line split across two reads still counts, and a line about a failed
    // forward is not a readiness signal however it is worded.
    if (readySeen || readies.length === 0) {
      return
    }
    const streaming = readyTail.split('\n').some((line) => {
      // The veto is for the line's own words. Everything after " from " is the repo, then the URL, so a
      // repo named owner/failover would otherwise silence readiness — and hook-id capture with it.
      const [said = ''] = line.split(/\sfrom\s/i)
      return READY_LINE.test(line) && !/error|fail/i.test(said)
    })
    if (streaming) {
      readySeen = true
      for (const ready of readies.splice(0)) {
        ready()
      }
    }
  }
  child.stderr?.on('data', (chunk: Buffer) => {
    const text = chunk.toString('utf8')
    // The tail, not the head: a long-lived child's last word is the one that explains the death.
    stderr = `${stderr}${text}`.slice(-STDERR_MAX)
    noteForReadiness(text)
  })
  // stdout is read and dropped beyond the readiness line: the extension ships as a binary, so which
  // stream carries that line is not knowable here, and a piped stream nobody drains blocks the child.
  child.stdout?.on('data', (chunk: Buffer) => noteForReadiness(chunk.toString('utf8')))
  /** The last thing it said, kept so a consumer that registers after the death still hears it. */
  let finalDetail: { code: number | null; stderr: string | null } | null = null
  const settle = (code: number | null): void => {
    if (ended) {
      return
    }
    ended = true
    const said = stderr ? redact(stderr, url) : null
    finalDetail = { code, stderr: said }
    for (const listener of exits.splice(0)) {
      listener(finalDetail)
    }
  }
  // `close`, not `exit`: stderr has drained, so the reason survives. A spawn that never happened
  // emits `error` and no `exit` at all — that is a death too, or the entry stays "running" forever.
  child.on('close', (code: number | null) => settle(code))
  child.on('error', (error: Error) => {
    stderr = `${stderr}${error.message}\n`
    settle(null)
  })
  return {
    onExit: (listener) => {
      // A death nobody was listening for yet is still a death: the caller hears it on registration.
      if (ended && finalDetail) {
        listener(finalDetail)
        return
      }
      exits.push(listener)
    },
    onReady: (listener) => {
      if (readySeen) {
        listener()
        return
      }
      readies.push(listener)
    },
    ...(child.pid === undefined ? {} : { pid: child.pid }),
    kill: () => {
      ended = true
      exits.splice(0)
      readies.splice(0)
      // SIGTERM to the whole group, then SIGKILL if it is still there: `signalProcessTree` reports
      // delivery, not exit, so the escalation is what actually guarantees the extension goes.
      const child_ = child
      void signalProcessTree(child).catch(() => false)
      const escalate = setTimeout(() => {
        if (child_.exitCode === null && !child_.killed) {
          void forceTerminateProcessTree(child).catch(() => false)
        }
      }, KILL_GRACE_MS)
      escalate.unref?.()
      child.once('close', () => clearTimeout(escalate))
    }
  }
}

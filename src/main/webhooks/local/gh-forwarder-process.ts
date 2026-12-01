// How a forwarder is actually run: the one place that knows `gh`'s argv, its readiness line, its
// stderr, and how to stop the process group `gh` forks the extension into.
import { spawnProcess } from '@orca/process-host'
import {
  forceTerminateProcessTree,
  signalProcessTree
} from '@orca/process-host/process-tree-termination'
import { ghExecFileAsync } from '../../git/command-runner/hosted-cli/gh-exec-file'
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

/** The relay hook the extension creates on the repo. A forwarder killed before it can clean up
 * leaves it behind, and every later spawn dies with `Hook already exists` until it is gone. */
const GH_WEBHOOK_RELAY_URL = 'https://webhook-forwarder.github.com/hook'

type GhHookRow = { id?: unknown; config?: { url?: unknown } }

/**
 * Removes a relay hook a killed forwarder left on the repo — only that URL, only that repo — so the
 * restart after `Hook already exists` can get its own. True when one was removed.
 */
export async function clearStaleGhWebhook(repo: string): Promise<boolean> {
  try {
    const { stdout } = await ghExecFileAsync(['api', `repos/${repo}/hooks`, '--paginate'], {
      timeout: 20_000
    })
    const rows: unknown = JSON.parse(stdout)
    const hooks = Array.isArray(rows) ? (rows as GhHookRow[]) : []
    const stale = hooks.flatMap((row) =>
      row.config?.url === GH_WEBHOOK_RELAY_URL && typeof row.id === 'number' ? [row.id] : []
    )
    for (const id of stale) {
      await ghExecFileAsync(['api', '-X', 'DELETE', `repos/${repo}/hooks/${id}`], {
        timeout: 20_000
      })
    }
    return stale.length > 0
  } catch (error) {
    console.warn('[webhooks] could not clear a stale gh webhook hook', error)
    return false
  }
}

/** `url` is handed over so a child can redact it from what it reports; see `spawnGhWebhookForward`. */
export type GhForwarderSpawn = (repo: string, url: string) => GhForwarderChild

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
    stdio: ['ignore', 'ignore', 'pipe'],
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
  // A consumer that registers `onReady` after the line already arrived still hears it: stdout is read
  // asynchronously, so the order is the extension's, not ours.
  let readySeen = false
  child.stderr?.on('data', (chunk: Buffer) => {
    const text = chunk.toString('utf8')
    // The tail, not the head: a long-lived child's last word is the one that explains the death.
    stderr = `${stderr}${text}`.slice(-STDERR_MAX)
    // Read from what has arrived, line by line: a line split across two reads still counts, and a
    // line about a failed forward is not a readiness signal however it is worded.
    if (readies.length > 0) {
      const streaming = stderr
        .split('\n')
        .some((line) => READY_LINE.test(line) && !/error|fail/i.test(line))
      if (streaming) {
        readySeen = true
        for (const ready of readies.splice(0)) {
          ready()
        }
      }
    }
  })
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

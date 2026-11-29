// The transport belongs to the host, so one `gh webhook forward` serves every bot subscribing to its
// repo: reference-counted, because one bot's switch-off must not silently kill another's events, and
// supervised, because a forwarder nobody restarts fails silently — which is the state this route was in.
import { spawnProcess } from '@orca/process-host'
import {
  forceTerminateProcessTree,
  signalProcessTree
} from '@orca/process-host/process-tree-termination'
import { ghExecFileAsync } from '../../git/command-runner/hosted-cli/gh-exec-file'
import { GH_FORWARD_EVENTS } from './gh-forward-event-rules'

/** A relaunch that keeps dying spends the owner's rate limit; the ladder ends at a minute. */
export const GH_FORWARD_BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000, 60_000]
/** A forwarder that stayed up this long starts its ladder again when it next dies. */
export const GH_FORWARD_STABLE_MS = 60_000
/** `gh webhook` prints this once it is streaming; before it, a spawned child is only "starting". */
const READY_LINE = /forwarding .*events|listening for .*events/i
/** Past this, a child that said nothing is taken as up: the line is gh's to change, not ours. */
export const GH_FORWARD_READY_MS = 15_000
/** The child's own words, kept short: what the panel shows when it will not stay up. */
const DETAIL_MAX = 200
const STDERR_MAX = 4_000
const EXTENSION_INSTALL_TIMEOUT_MS = 120_000

/** A running `gh webhook forward`, as the supervisor drives it. */
export type GhForwarderChild = {
  /** Called once when it ends by itself; a killed one is not waited on. */
  onExit: (listener: (detail: { code: number | null; stderr: string | null }) => void) => void
  /** The child says it is streaming: `running` means this, never that a spawn returned. */
  onReady?: (listener: () => void) => void
  kill: () => void
}

/** `url` is handed over so a child can redact it from what it reports; see `spawnGhWebhookForward`. */
export type GhForwarderSpawn = (repo: string, url: string) => GhForwarderChild

/** `failed`: the ladder is exhausted and it is still coming back at the minute cap. */
export type GhForwarderStatus =
  | 'starting'
  | 'running'
  | 'restarting'
  | 'waiting'
  | 'stopped'
  | 'failed'

/** One repo's forwarder, as the panel and the tests read it. */
export type GhForwarderState = {
  repo: string
  /** Bots whose switch keeps it running: one leaves and it stays, the last one leaves and it stops. */
  subscribers: number
  status: GhForwarderStatus
  /** Why it is not running: the child's own word, or that the ingress has no URL yet. */
  detail: string | null
  /** How many times it has had to be restarted since it last stayed up a while. */
  restarts: number
}

type Entry = {
  repo: string
  subscribers: number
  child: GhForwarderChild | null
  status: GhForwarderStatus
  detail: string | null
  restarts: number
  startedAt: number | null
  cancelRestart: (() => void) | null
  cancelReady: (() => void) | null
}

export type GhForwarderSupervisorDeps = {
  spawn: GhForwarderSpawn
  /** The ingress URL to forward into; null while the listener holds no port. */
  url: () => string | null
  now?: () => number
  setTimer?: (run: () => void, delayMs: number) => () => void
}

export class GhForwarderSupervisor {
  /** Keyed folded: two bots naming `StablyAI/orca` and `stablyai/orca` share one transport. */
  private readonly entries = new Map<string, Entry>()
  private readonly now: () => number
  private readonly setTimer: (run: () => void, delayMs: number) => () => void

  constructor(private readonly deps: GhForwarderSupervisorDeps) {
    this.now = deps.now ?? Date.now
    this.setTimer =
      deps.setTimer ??
      ((run, delayMs) => {
        const timer = setTimeout(run, delayMs)
        timer.unref?.()
        return () => clearTimeout(timer)
      })
  }

  /**
   * The repos that must be forwarding, and how many bots each is for. Idempotent: a forwarder already
   * running for a repo is left alone, so a second subscriber never restarts the first one's stream.
   */
  reconcile(subscribers: ReadonlyMap<string, number>): void {
    const wanted = new Map<string, { repo: string; count: number }>()
    for (const [repo, count] of subscribers) {
      const key = repo.toLowerCase()
      const known = wanted.get(key)
      wanted.set(key, { repo: known?.repo ?? repo, count: (known?.count ?? 0) + count })
    }
    for (const [key, entry] of this.entries) {
      const next = wanted.get(key)
      if (next && next.count > 0) {
        entry.subscribers = next.count
        // It was waiting on the ingress: a later reconcile that finds a URL starts it then.
        if (entry.status === 'waiting') {
          this.start(entry)
        }
        continue
      }
      // The last subscriber left. A pending restart is cancelled rather than raced.
      this.stopEntry(entry)
      this.entries.delete(key)
    }
    for (const [key, next] of wanted) {
      if (next.count <= 0 || this.entries.has(key)) {
        continue
      }
      const entry: Entry = {
        repo: next.repo,
        subscribers: next.count,
        child: null,
        status: 'starting',
        detail: null,
        restarts: 0,
        startedAt: null,
        cancelRestart: null,
        cancelReady: null
      }
      this.entries.set(key, entry)
      this.start(entry)
    }
  }

  /** Quitting: nothing is restarted, and every child's process tree is killed now. */
  stop(): void {
    for (const entry of this.entries.values()) {
      this.stopEntry(entry)
    }
    this.entries.clear()
  }

  states(): GhForwarderState[] {
    return [...this.entries.values()]
      .map(({ repo, subscribers, status, detail, restarts }) => ({
        repo,
        subscribers,
        status,
        detail,
        restarts
      }))
      .sort((left, right) => left.repo.localeCompare(right.repo))
  }

  private start(entry: Entry): void {
    entry.cancelRestart?.()
    entry.cancelRestart = null
    const url = this.deps.url()
    if (!url) {
      // Nothing to forward into: the listener has not bound, so retried by the next reconcile.
      entry.status = 'waiting'
      entry.detail = 'the local webhook listener has no URL'
      return
    }
    entry.status = 'starting'
    entry.detail = null
    entry.startedAt = this.now()
    let child: GhForwarderChild
    try {
      child = this.deps.spawn(entry.repo, url)
    } catch (error) {
      // A spawn that throws synchronously is a death like any other: restart it, never crash the host.
      this.exited(entry, null, error instanceof Error ? error.message : String(error))
      return
    }
    entry.child = child
    // Running means gh said it is streaming, not that a fork succeeded.
    entry.cancelReady = this.setTimer(() => {
      entry.cancelReady = null
      if (entry.child === child && entry.status === 'starting') {
        entry.status = 'running'
      }
    }, GH_FORWARD_READY_MS)
    child.onExit(({ code, stderr }) => this.exited(entry, code, stderr))
    child.onReady?.(() => {
      if (entry.child === child && entry.status === 'starting') {
        entry.cancelReady?.()
        entry.cancelReady = null
        entry.status = 'running'
      }
    })
  }

  private exited(entry: Entry, code: number | null, stderr: string | null): void {
    entry.child = null
    entry.cancelReady?.()
    entry.cancelReady = null
    const stable = entry.startedAt !== null && this.now() - entry.startedAt >= GH_FORWARD_STABLE_MS
    entry.startedAt = null
    if (stable) {
      entry.restarts = 0
    }
    // Still wanted: a forwarder that gave up for good is exactly what the switch promises not to do.
    if (this.entries.get(entry.repo.toLowerCase()) !== entry) {
      return
    }
    const delay = GH_FORWARD_BACKOFF_MS[Math.min(entry.restarts, GH_FORWARD_BACKOFF_MS.length - 1)]
    entry.restarts += 1
    // Past the ladder it still retries at the cap, but says so instead of looking merely unlucky.
    entry.status = entry.restarts > GH_FORWARD_BACKOFF_MS.length ? 'failed' : 'restarting'
    entry.detail = childDetail(code, stderr)
    entry.cancelRestart = this.setTimer(() => {
      entry.cancelRestart = null
      if (this.entries.get(entry.repo.toLowerCase()) === entry) {
        this.start(entry)
      }
    }, delay)
  }

  private stopEntry(entry: Entry): void {
    entry.cancelRestart?.()
    entry.cancelRestart = null
    entry.cancelReady?.()
    entry.cancelReady = null
    entry.child?.kill()
    entry.child = null
    entry.startedAt = null
    entry.status = 'stopped'
    entry.detail = null
  }
}

function childDetail(code: number | null, stderr: string | null): string | null {
  const said = stderr
    ?.split('\n')
    .findLast((line) => line.trim().length > 0)
    ?.trim()
    .slice(0, DETAIL_MAX)
  if (said) {
    return said
  }
  return code === null || code === 0 ? null : `gh exited with ${String(code)}`
}

/**
 * `gh webhook` is an official extension, so the switch installs it rather than asking the owner to:
 * one `gh extension list` when the switch goes on, one install if it is missing, both offline-cheap.
 */
export async function ensureGhWebhookExtension(): Promise<boolean> {
  try {
    const { stdout } = await ghExecFileAsync(['extension', 'list'], { timeout: 20_000 })
    if (/gh-webhook/i.test(stdout)) {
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
    detached: true,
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
  child.stderr?.on('data', (chunk: Buffer) => {
    const text = chunk.toString('utf8')
    // The tail, not the head: a long-lived child's last word is the one that explains the death.
    stderr = `${stderr}${text}`.slice(-STDERR_MAX)
    if (READY_LINE.test(text)) {
      for (const ready of readies.splice(0)) {
        ready()
      }
    }
  })
  const settle = (code: number | null): void => {
    if (ended) {
      return
    }
    ended = true
    const said = stderr ? redact(stderr, url) : null
    for (const listener of exits.splice(0)) {
      listener({ code, stderr: said })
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
      if (!ended) {
        exits.push(listener)
      }
    },
    onReady: (listener) => {
      readies.push(listener)
    },
    kill: () => {
      ended = true
      exits.splice(0)
      readies.splice(0)
      // The extension is a child of `gh`: signal the whole group, then escalate if it will not go.
      void signalProcessTree(child)
        .then((stopped) => (stopped ? true : forceTerminateProcessTree(child)))
        .catch(() => undefined)
    }
  }
}

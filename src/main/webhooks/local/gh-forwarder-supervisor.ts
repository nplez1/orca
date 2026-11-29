// The transport belongs to the host, so one `gh webhook forward` serves every bot subscribing to its
// repo: reference-counted, because one bot's switch-off must not silently kill another's events, and
// supervised, because a forwarder nobody restarts fails silently — which is the state this route was in.
import { spawnProcess } from '@orca/process-host'
import { GH_FORWARD_EVENTS } from './gh-forward-event-rules'

/** A relaunch that keeps dying spends the owner's rate limit; the ladder ends at a minute. */
export const GH_FORWARD_BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000, 60_000]
/** A forwarder that stayed up this long starts its ladder again when it next dies. */
export const GH_FORWARD_STABLE_MS = 60_000
/** The child's own words, kept short: what the panel shows when it will not stay up. */
const DETAIL_MAX = 200

/** A running `gh webhook forward`, as the supervisor drives it. */
export type GhForwarderChild = {
  /** Called once, when it ends by itself; a killed one is not waited on. */
  onExit: (listener: (detail: { code: number | null; stderr: string | null }) => void) => void
  kill: () => void
}

export type GhForwarderSpawn = (repo: string, url: string) => GhForwarderChild

export type GhForwarderStatus = 'starting' | 'running' | 'restarting' | 'waiting' | 'stopped'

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
}

export type GhForwarderSupervisorDeps = {
  spawn: GhForwarderSpawn
  /** The ingress URL to forward into; null while the listener holds no port. */
  url: () => string | null
  now?: () => number
  setTimer?: (run: () => void, delayMs: number) => () => void
}

export class GhForwarderSupervisor {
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
    for (const entry of this.entries.values()) {
      const wanted = subscribers.get(entry.repo) ?? 0
      if (wanted > 0) {
        entry.subscribers = wanted
        // It was waiting on the ingress: a later reconcile that finds a URL starts it then.
        if (entry.status === 'waiting') {
          this.start(entry)
        }
        continue
      }
      // The last subscriber left. A pending restart is cancelled rather than raced.
      this.stopEntry(entry)
      this.entries.delete(entry.repo)
    }
    for (const [repo, count] of subscribers) {
      if (count <= 0 || this.entries.has(repo)) {
        continue
      }
      const entry: Entry = {
        repo,
        subscribers: count,
        child: null,
        status: 'starting',
        detail: null,
        restarts: 0,
        startedAt: null,
        cancelRestart: null
      }
      this.entries.set(repo, entry)
      this.start(entry)
    }
  }

  /** Quitting: nothing is restarted, and every child is killed now. */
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
      // The listener falls back to an ephemeral port only while another process holds this
      // profile's: retried by the next reconcile, never with a URL that 404s.
      entry.status = 'waiting'
      entry.detail = 'the local webhook listener has no URL'
      return
    }
    entry.status = 'starting'
    entry.detail = null
    entry.startedAt = this.now()
    const child = this.deps.spawn(entry.repo, url)
    entry.child = child
    entry.status = 'running'
    child.onExit(({ code, stderr }) => this.exited(entry, code, stderr))
  }

  private exited(entry: Entry, code: number | null, stderr: string | null): void {
    entry.child = null
    const stable = entry.startedAt !== null && this.now() - entry.startedAt >= GH_FORWARD_STABLE_MS
    entry.startedAt = null
    if (stable) {
      entry.restarts = 0
    }
    // Still wanted: a forwarder that gave up for good is exactly what the switch promises not to do.
    if (this.entries.get(entry.repo) !== entry) {
      return
    }
    const delay = GH_FORWARD_BACKOFF_MS[Math.min(entry.restarts, GH_FORWARD_BACKOFF_MS.length - 1)]
    entry.restarts += 1
    entry.status = 'restarting'
    entry.detail = childDetail(code, stderr)
    entry.cancelRestart = this.setTimer(() => {
      entry.cancelRestart = null
      if (this.entries.get(entry.repo) === entry) {
        this.start(entry)
      }
    }, delay)
  }

  private stopEntry(entry: Entry): void {
    entry.cancelRestart?.()
    entry.cancelRestart = null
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
 * The real forwarder: one process per repo, streaming the curated event set into this host's ingress.
 * Output is read only to say why it stopped, so a chatty child cannot grow without a bound.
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
    env: {
      ...process.env,
      GH_PROMPT_DISABLED: '1',
      GH_TELEMETRY: process.env.GH_TELEMETRY ?? 'false'
    }
  })
  let stderr = ''
  child.stderr?.on('data', (chunk: Buffer) => {
    if (stderr.length < 4_000) {
      stderr += chunk.toString('utf8')
    }
  })
  const listeners: ((detail: { code: number | null; stderr: string | null }) => void)[] = []
  let ended = false
  child.on('exit', (code) => {
    ended = true
    for (const listener of listeners.splice(0)) {
      listener({ code, stderr: stderr || null })
    }
  })
  child.on('error', (error: Error) => {
    stderr = `${stderr}${error.message}\n`
  })
  return {
    onExit: (listener) => {
      if (ended) {
        return
      }
      listeners.push(listener)
    },
    kill: () => {
      ended = true
      listeners.splice(0)
      child.kill()
    }
  }
}

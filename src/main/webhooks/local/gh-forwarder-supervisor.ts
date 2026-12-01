// The transport belongs to the host, so one `gh webhook forward` serves every bot subscribing to its
// repo: reference-counted, because one bot's switch-off must not silently kill another's events, and
// supervised, because a forwarder nobody restarts fails silently — which is the state this route was in.
// The process itself — argv, readiness, stderr, the group kill — is `gh-forwarder-process.ts`.
import {
  clearStaleGhWebhook,
  type GhForwarderChild,
  type GhForwarderSpawn
} from './gh-forwarder-process'

export {
  clearStaleGhWebhook,
  ensureGhWebhookExtension,
  KILL_GRACE_MS,
  spawnGhWebhookForward,
  type GhForwarderChild,
  type GhForwarderSpawn
} from './gh-forwarder-process'

/** A relaunch that keeps dying spends the owner's rate limit; the ladder ends at a minute. */
export const GH_FORWARD_BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000, 60_000]
/** A forwarder that stayed up this long starts its ladder again when it next dies. */
export const GH_FORWARD_STABLE_MS = 60_000
/** A child that says nothing is taken as up this long after spawn: the line is gh's, not ours. */
export const GH_FORWARD_READY_MS = 15_000
/** The child's own words, kept short: what the panel shows when it will not stay up. */
const DETAIL_MAX = 200
/** The extension's refusal when a previous forwarder's relay hook is still on the repo. */
const DUPLICATE_HOOK = /hook already exists/i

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
  /** When it said it was streaming: the stability clock counts from here, not from the fork. */
  readyAt: number | null
  cancelRestart: (() => void) | null
  cancelReady: (() => void) | null
  /** The leftover hook is being cleared, so the retry waits for it instead of racing it. */
  pendingClear: Promise<unknown> | null
  /** Cleared once per entry: a second duplicate means something else, and is not a delete loop. */
  staleCleared: boolean
}

export type GhForwarderSupervisorDeps = {
  spawn: GhForwarderSpawn
  /** The ingress URL to forward into; null while the listener holds no port. */
  url: () => string | null
  /** Removes the relay hook a killed forwarder left on a repo; see `clearStaleGhWebhook`. */
  clearStaleHook?: (repo: string) => Promise<boolean>
  now?: () => number
  setTimer?: (run: () => void, delayMs: number) => () => void
}

/** The child's last word, or its exit code when it said nothing: never more than a line. */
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
        readyAt: null,
        cancelRestart: null,
        cancelReady: null,
        pendingClear: null,
        staleCleared: false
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
        this.markRunning(entry)
      }
    }, GH_FORWARD_READY_MS)
    child.onExit(({ code, stderr }) => this.exited(entry, code, stderr))
    child.onReady?.(() => {
      if (entry.child === child && entry.status === 'starting') {
        entry.cancelReady?.()
        entry.cancelReady = null
        this.markRunning(entry)
      }
    })
  }

  private markRunning(entry: Entry): void {
    entry.status = 'running'
    entry.readyAt = this.now()
  }

  private exited(entry: Entry, code: number | null, stderr: string | null): void {
    entry.child = null
    entry.cancelReady?.()
    entry.cancelReady = null
    // Stable from readiness: a child that hung for a minute and died proves nothing about the route.
    const stable = entry.readyAt !== null && this.now() - entry.readyAt >= GH_FORWARD_STABLE_MS
    entry.startedAt = null
    entry.readyAt = null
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
    if (entry.detail !== null && DUPLICATE_HOOK.test(entry.detail) && !entry.staleCleared) {
      // A killed forwarder leaves its relay hook on the repo, and every retry after it dies on the
      // duplicate: clear it once, and let the retry wait for the delete rather than race it.
      entry.staleCleared = true
      entry.pendingClear = (this.deps.clearStaleHook ?? clearStaleGhWebhook)(entry.repo).catch(
        () => false
      )
    }
    entry.cancelRestart = this.setTimer(() => {
      entry.cancelRestart = null
      const restart = (): void => {
        if (this.entries.get(entry.repo.toLowerCase()) === entry) {
          this.start(entry)
        }
      }
      if (entry.pendingClear === null) {
        restart()
        return
      }
      const pending = entry.pendingClear
      entry.pendingClear = null
      void pending.then(restart)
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
    entry.readyAt = null
    entry.status = 'stopped'
    entry.detail = null
  }
}

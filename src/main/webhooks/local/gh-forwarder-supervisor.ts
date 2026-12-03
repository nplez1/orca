// The transport belongs to the host, so one `gh webhook forward` serves every bot subscribing to its
// repo: reference-counted, because one bot's switch-off must not silently kill another's events, and
// supervised, because a forwarder nobody restarts fails silently — which is the state this route was in.
// The process itself — argv, readiness, stderr, the group kill — is `gh-forwarder-process.ts`.
import {
  deleteGhWebhook,
  forwarderHookId,
  type GhForwarderChild,
  type GhForwarderSpawn
} from './gh-forwarder-process'

export {
  deleteGhWebhook,
  ensureGhWebhookExtension,
  forwarderHookId,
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
/** The extension's refusal when a relay hook is already on the repo — this host's leftover, or another
 * computer's live one; GitHub allows one forwarder per repository. */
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
}

export type GhForwarderSupervisorDeps = {
  spawn: GhForwarderSpawn
  /** The ingress URL to forward into; null while the listener holds no port. */
  url: () => string | null
  /** This repo's relay hook id, read after a forwarder streams; see `forwarderHookId`. */
  readHookId?: (repo: string) => Promise<number | null>
  /** Deletes one hook id; see `deleteGhWebhook`. */
  deleteHook?: (repo: string, hookId: number) => Promise<boolean>
  now?: () => number
  setTimer?: (run: () => void, delayMs: number) => () => void
}

/** The child's own reason, or its exit code when it said nothing: never more than a line. */
function childDetail(code: number | null, stderr: string | null): string | null {
  const lines = (stderr ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  // The extension prints cobra's whole usage after its error, so the last line is a flag list. The
  // "Error:" line is the one that says why, and the row shows that rather than `-U, --url string`.
  const said = (lines.findLast((line) => line.startsWith('Error:')) ?? lines.at(-1))?.slice(
    0,
    DETAIL_MAX
  )
  if (said) {
    return said
  }
  return code === null || code === 0 ? null : `gh exited with ${String(code)}`
}

export class GhForwarderSupervisor {
  /** Keyed folded: two bots naming `StablyAI/orca` and `stablyai/orca` share one transport. */
  private readonly entries = new Map<string, Entry>()
  /**
   * The hook id this host's own forwarder last created, per repo, outliving the entry: a switch-off
   * kills the child and takes its entry with it, and the hook that kill leaves behind is still this
   * host's to remove when the switch comes back on. Keyed folded, like `entries`.
   */
  private readonly ownHookIds = new Map<string, number>()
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
        pendingClear: null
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
      if (entry.child !== child) {
        return
      }
      // The hook exists the moment the child streams, whatever the entry's own status says.
      this.captureHookId(entry, child)
      if (entry.status === 'starting') {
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

  /**
   * The hook id this host just created, read only while its own child is still streaming: once that
   * child dies the hook may already be someone else's, because GitHub allows one forwarder per repo.
   */
  private captureHookId(entry: Entry, child: GhForwarderChild): void {
    void (this.deps.readHookId ?? forwarderHookId)(entry.repo)
      .then((id) => {
        // Held, never forgotten on a null read: ids are unique, so a held one can only ever remove
        // this host's own hook, and a hook already gone answers 404 — which counts as deleted.
        if (entry.child === child && id !== null) {
          this.ownHookIds.set(entry.repo.toLowerCase(), id)
        }
      })
      .catch(() => {})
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
      // The ladder starts over: a rare drop is not a broken route. The hook id stays, because a long
      // run can die leaving that same hook behind.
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
    // Matched against the whole stderr, not the one-line detail: the extension prints cobra's usage
    // after its error, so the last line says nothing about the cause.
    if (DUPLICATE_HOOK.test(stderr ?? '')) {
      const key = entry.repo.toLowerCase()
      const mine = this.ownHookIds.get(key) ?? null
      if (mine !== null) {
        // This host's own leftover hook: the one case where the duplicate is ours to remove. The retry
        // waits for the delete rather than racing it.
        entry.pendingClear = (this.deps.deleteHook ?? deleteGhWebhook)(entry.repo, mine)
          .catch(() => false)
          .then((deleted) => {
            // Only a delete that went drops the id: one that failed leaves the leftover this host's,
            // and the next death offers that same id again instead of blaming another computer.
            if (deleted && this.ownHookIds.get(key) === mine) {
              this.ownHookIds.delete(key)
            }
            return deleted
          })
      } else {
        // GitHub allows one forwarder per repository and this host holds no id of its own, so the hook is
        // either another computer's or a leftover from this one. Deleting it could break the first case,
        // so the row says what is known and the one check that settles which it is.
        entry.detail =
          `${entry.repo} already has a forwarder hook: another computer, or a leftover from this one. ` +
          `List repos/${entry.repo}/hooks and remove it with gh api -X DELETE only if its config.url is ` +
          `webhook-forwarder.github.com/hook and no other computer is forwarding this repo`
      }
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
    // The id is deliberately not dropped here: see `ownHookIds`.
    entry.pendingClear = null
    entry.status = 'stopped'
    entry.detail = null
  }
}

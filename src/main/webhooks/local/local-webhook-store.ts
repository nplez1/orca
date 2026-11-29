// This computer's webhooks, in a file of the fork's own: Orca Cloud's ledger holds the cloud's hooks
// and the changes it has yet to confirm, and a local hook has neither, so it lives beside it rather
// than inside a schema the cloud owns. A call's body is its own file, so a delivery touches one small
// file instead of rewriting everything this computer has kept. Every change goes through one queue, so
// two overlapping writes cannot each clone the same state and lose the other's. The writes are awaited
// off the main thread on POSIX; on win32 writeSecureFileAsync is synchronous throughout (see `write`).
import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { WebhookEnvelope } from '../../../shared/connector-webhook-routes'
import { writeSecureFileAsync } from '../../../shared/secure-storage/secure-file-async-write'
import { isMissingFileError } from '../../runtime/rpc/server/pairing/device-registry-corruption'
import {
  emptyStore,
  StoredStore,
  type LocalCall,
  type LocalForwarding,
  type LocalHook,
  type LocalIngress,
  type LocalIntent,
  type LocalSubscription
} from './local-webhook-store-schemas'

export {
  LOCAL_FORWARD_REPOS_MAX,
  LOCAL_WEBHOOK_EPOCH,
  type LocalCall,
  type LocalForwarding,
  type LocalHook,
  type LocalIngress,
  type LocalSubscription
} from './local-webhook-store-schemas'

export const LOCAL_WEBHOOK_DIR = 'local-webhooks'
const STORE_FILE = 'local-webhooks.json'
const CALLS_DIR = 'calls'
/** A hook minted before its automation was saved is kept this long, as the cloud keeps a mint intent. */
export const LOCAL_MINT_GRACE_MS = 10 * 60 * 1000

/** Folded and order-free: GitHub repo names compare that way, and the store keeps a list. */
function sameRepos(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) {
    return false
  }
  const folded = new Set(right.map((repo) => repo.toLowerCase()))
  return left.every((repo) => folded.has(repo.toLowerCase()))
}

/** A queued change: what it worked out, and whether the index has to be written for it. */
type Change<T> = { changed: boolean; value: T }

export class LocalWebhookStore {
  private stored: StoredStore | null = null
  private loading: Promise<void> | null = null
  private queue: Promise<void> = Promise.resolve()

  constructor(private readonly userDataPath: string) {}

  get path(): string {
    return join(this.userDataPath, LOCAL_WEBHOOK_DIR, STORE_FILE)
  }

  /** One call's body, owner-only, named by the id the ledger and the call file already know. */
  bodyPath(callId: string): string {
    return join(this.userDataPath, LOCAL_WEBHOOK_DIR, CALLS_DIR, `${callId}.json`)
  }

  /** Reads the index once; every reader after that is served from memory. */
  async load(): Promise<void> {
    this.loading ??= this.read()
    await this.loading
  }

  private async read(): Promise<void> {
    if (this.stored) {
      return
    }
    try {
      const parsed = StoredStore.safeParse(JSON.parse(await readFile(this.path, 'utf8')))
      if (parsed.success) {
        this.stored = parsed.data
        return
      }
    } catch (error) {
      if (!isMissingFileError(error)) {
        console.warn('[webhooks] this computer’s local webhooks were unreadable; starting empty')
      }
    }
    this.stored = emptyStore()
  }

  private async index(): Promise<StoredStore> {
    await this.load()
    return this.stored ?? emptyStore()
  }

  /** One change at a time, each over the state the one before it left: two overlapping writes would
   *  otherwise clone the same index and the last to finish would silently drop the other's row. */
  private enqueue<T>(task: (draft: StoredStore) => Promise<Change<T>> | Change<T>): Promise<T> {
    const run = this.queue.then(async () => {
      const draft = structuredClone(await this.index())
      const { changed, value } = await task(draft)
      if (changed) {
        await this.write(this.path, draft)
        this.stored = draft
      }
      return value
    })
    // The queue outlives a failed write, so one refusal does not wedge every later change.
    this.queue = run.then(
      () => undefined,
      () => undefined
    )
    return run
  }

  /** Staged, owner-only and durable: the one write this store does. Off the thread on POSIX; on win32
   *  the helper writes, chmods and fsyncs synchronously, so a delivery there is two blocking writes. */
  private write(target: string, value: unknown): Promise<void> {
    return writeSecureFileAsync(target, JSON.stringify(value, null, 2), { durable: true }).then(
      () => undefined
    )
  }

  hooks(): readonly LocalHook[] {
    return this.stored?.hooks ?? []
  }

  hook(hookId: string): LocalHook | undefined {
    return this.hooks().find((entry) => entry.hookId === hookId)
  }

  calls(): readonly LocalCall[] {
    return this.stored?.calls ?? []
  }

  call(callId: string): LocalCall | undefined {
    return this.calls().find((entry) => entry.callId === callId)
  }

  /** A call's body, read back for the run that quotes it; undefined once its row is gone. */
  async envelope(callId: string): Promise<WebhookEnvelope | undefined> {
    await this.load()
    if (!this.call(callId)) {
      return undefined
    }
    try {
      const parsed = WebhookEnvelope.safeParse(
        JSON.parse(await readFile(this.bodyPath(callId), 'utf8'))
      )
      return parsed.success ? parsed.data : undefined
    } catch (error) {
      if (!isMissingFileError(error)) {
        console.warn('[webhooks] could not read a local call’s body', error)
      }
    }
    return undefined
  }

  putHook(hook: LocalHook): Promise<void> {
    return this.enqueue((draft) => {
      draft.hooks = [...draft.hooks.filter((entry) => entry.hookId !== hook.hookId), hook]
      return { changed: true, value: undefined }
    })
  }

  /** The host's ingress hook, once its switch has needed one. */
  ingress(): LocalIngress | null {
    return this.stored?.ingress ?? null
  }

  putIngress(ingress: LocalIngress): Promise<void> {
    return this.enqueue((draft) => {
      draft.ingress = ingress
      return { changed: true, value: undefined }
    })
  }

  /** The bots whose switch is on, and the repos each receives events from. */
  subscriptions(): readonly LocalSubscription[] {
    return this.stored?.subscriptions ?? []
  }

  putSubscription(subscription: LocalSubscription): Promise<void> {
    return this.enqueue((draft) => {
      draft.subscriptions = [
        ...draft.subscriptions.filter((entry) => entry.botId !== subscription.botId),
        subscription
      ]
      return { changed: true, value: undefined }
    })
  }

  /** Switched off: its repos stop being forwarded once nothing else subscribes to them. */
  dropSubscription(botId: string): Promise<void> {
    return this.enqueue((draft) => {
      const kept = draft.subscriptions.filter((entry) => entry.botId !== botId)
      if (kept.length === draft.subscriptions.length) {
        return { changed: false, value: undefined }
      }
      draft.subscriptions = kept
      return { changed: true, value: undefined }
    })
  }

  /** A bot was deleted: its switch goes with it, or its forwarder outlives every control over it. */
  pruneSubscriptions(keepBot: (botId: string) => boolean): Promise<void> {
    return this.enqueue((draft) => {
      const kept = draft.subscriptions.filter((entry) => keepBot(entry.botId))
      if (kept.length === draft.subscriptions.length) {
        return { changed: false, value: undefined }
      }
      draft.subscriptions = kept
      return { changed: true, value: undefined }
    })
  }

  /**
   * Follows a bot's repos, but only while its switch is still a workspaces one: a switch-off that lands
   * while a refresh is in flight wins, instead of being written back by a stale pass.
   */
  updateSubscription(botId: string, repos: readonly string[], at: number): Promise<void> {
    return this.enqueue((draft) => {
      const entry = draft.subscriptions.find((row) => row.botId === botId)
      if (!entry || entry.source !== 'workspaces' || sameRepos(entry.repos, repos)) {
        return { changed: false, value: undefined }
      }
      entry.repos = [...repos]
      entry.at = at
      return { changed: true, value: undefined }
    })
  }

  forwarding(): LocalForwarding {
    return this.stored?.forwarding ?? { matched: 0, unmatched: 0, at: 0 }
  }

  /** One delivery counted: matched when some rule took it, unmatched when none did. */
  countForwarding(matched: boolean, at: number): Promise<void> {
    return this.enqueue((draft) => {
      const { matched: took, unmatched: missed } = draft.forwarding
      draft.forwarding = {
        matched: took + (matched ? 1 : 0),
        unmatched: missed + (matched ? 0 : 1),
        at
      }
      return { changed: true, value: undefined }
    })
  }

  /** A hook, its pending mint and the calls still waiting for it: nothing can answer for them once it is gone. */
  async dropHook(hookId: string): Promise<void> {
    const dropped = await this.enqueue((draft) => {
      const going = draft.calls.filter((entry) => entry.hookId === hookId)
      draft.hooks = draft.hooks.filter((entry) => entry.hookId !== hookId)
      draft.intents = draft.intents.filter((entry) => entry.hookId !== hookId)
      draft.calls = draft.calls.filter((entry) => entry.hookId !== hookId)
      return { changed: true, value: going.map((entry) => entry.callId) }
    })
    await removeBodies(this, dropped)
  }

  /**
   * The body first, so a row never names a body that is not there. False when the hook went while the
   * body was being written: its call has nothing left to answer for.
   */
  putCall(call: LocalCall, envelope: WebhookEnvelope): Promise<boolean> {
    return this.enqueue(async (draft) => {
      if (!draft.hooks.some((entry) => entry.hookId === call.hookId)) {
        return { changed: false, value: false }
      }
      await this.write(this.bodyPath(call.callId), envelope)
      draft.calls = [...draft.calls.filter((entry) => entry.callId !== call.callId), call]
      return { changed: true, value: true }
    })
  }

  async dropCall(callId: string): Promise<void> {
    const dropped = await this.enqueue((draft) => {
      if (!draft.calls.some((entry) => entry.callId === callId)) {
        return { changed: false, value: false }
      }
      draft.calls = draft.calls.filter((entry) => entry.callId !== callId)
      return { changed: true, value: true }
    })
    if (dropped) {
      await removeBodies(this, [callId])
    }
  }

  intents(): readonly LocalIntent[] {
    return this.stored?.intents ?? []
  }

  /** A hook minted for an automation whose save has not landed yet. */
  saveIntent(intent: LocalIntent): Promise<void> {
    return this.enqueue((draft) => {
      draft.intents = [...draft.intents.filter((entry) => entry.hookId !== intent.hookId), intent]
      return { changed: true, value: undefined }
    })
  }

  dropIntent(hookId: string): Promise<void> {
    return this.enqueue((draft) => {
      if (!draft.intents.some((entry) => entry.hookId === hookId)) {
        return { changed: false, value: undefined }
      }
      draft.intents = draft.intents.filter((entry) => entry.hookId !== hookId)
      return { changed: true, value: undefined }
    })
  }

  /** Drops what nothing needs again: unlisted hooks, and bodies no ledger row owns. */
  async prune(
    keepHook: (hook: LocalHook) => boolean,
    keepCalls: ReadonlySet<string>
  ): Promise<void> {
    const gone = await this.enqueue((draft) => {
      const stale = draft.calls.filter((entry) => !keepCalls.has(entry.callId))
      const listed = draft.hooks.filter(keepHook)
      const unchanged = stale.length === 0 && listed.length === draft.hooks.length
      if (unchanged) {
        const none: string[] = []
        return { changed: false, value: none }
      }
      const kept = new Set(listed.map((hook) => hook.hookId))
      draft.hooks = listed
      draft.intents = draft.intents.filter((intent) => kept.has(intent.hookId))
      draft.calls = draft.calls.filter((entry) => keepCalls.has(entry.callId))
      return { changed: true, value: stale.map((entry) => entry.callId) }
    })
    await removeBodies(this, gone)
  }
}

async function removeBodies(store: LocalWebhookStore, callIds: readonly string[]): Promise<void> {
  for (const callId of callIds) {
    try {
      await rm(store.bodyPath(callId), { force: true })
    } catch (error) {
      console.warn('[webhooks] could not delete a local call’s body', error)
    }
  }
}

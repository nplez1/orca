// This computer's webhooks beside Orca Cloud's: the listener takes a call, the store keeps it, and the
// same run path offers every call it has not settled again after a restart. A host may hold both kinds
// at once, so a save asks which one it is making first, and an edit keeps whichever it already was.
import { join } from 'node:path'
import {
  automationWebhookTrigger,
  type AutomationRunEvent,
  type AutomationWebhookTrigger
} from '../../../shared/automation-event-triggers'
import type { Automation } from '../../../shared/automations/automation-definition'
import type { AutomationRun } from '../../../shared/automations/history/automation-run'
import { hookIdOfRule } from '../../../shared/connector-webhook-contract'
import type { GhForwardHostState } from '../../../shared/rpc-contract/webhooks-params'
import type { LocalSignIns } from '../../../shared/bots/connectors/bot-connectors-view'
import type { EventStartGate } from '../../automations/automation-trigger-runs'
import { WebhookCallRuns } from '../webhook-call-runs'
import { webhookCloudCalls, type WebhookCloudCalls } from '../webhook-cloud-routes'
import { WebhookHostLedger } from '../webhook-host-ledger'
import type { WebhookHostServiceDeps } from '../webhook-host-service'
import { WebhookRecoverySweep } from '../webhook-recovery-sweep'
import type { GhForwarderSpawn } from './gh-forwarder-supervisor'
import { LocalWebhookAdmission } from './local-webhook-admission'
import { LocalWebhookForwarding } from './local-webhook-forwarding'
import { LocalWebhookListener } from './local-webhook-listener'
import {
  settleLocally,
  type LocalWebhookSettleInput,
  type LocalWebhookSettleResult
} from './local-webhook-settle'
import { localHookListed, localWebhookRoutes, localWebhookUrls } from './local-webhook-routes'
import {
  LOCAL_MINT_GRACE_MS,
  LOCAL_WEBHOOK_DIR,
  LocalWebhookStore,
  type LocalHook
} from './local-webhook-store'

/** Local hooks are not the cloud's, so their calls are not either: their own ledger, in their own file. */
export const LOCAL_LEDGER_ACCOUNT = 'local'

export type LocalWebhooksDeps = {
  userDataPath: string
  cloud: WebhookHostServiceDeps['cloud']
  automations: {
    list: () => readonly Automation[]
    runs: (automationId: string) => readonly AutomationRun[]
  }
  botFolder: (botId: string) => string | null
  runForEvent: (
    automationId: string,
    event: AutomationRunEvent,
    gate: EventStartGate
  ) => Promise<AutomationRun | null>
  /** The GitHub repos a bot works in: the default a switch with no list of its own subscribes to. */
  botRepos?: (botId: string) => readonly string[]
  /** Whether the bot still exists, so a deleted bot's switch does not outlive it. */
  botExists?: (botId: string) => boolean
  /** Whether `gh` is installed and signed in here: the switch's gate. */
  ghSignIn?: () => Promise<LocalSignIns['gh']>
  /** Installs the `gh-webhook` extension when it is missing; false refuses the switch. */
  ensureForwarderExtension?: () => Promise<boolean>
  /** The forwarder's process factory; the real `gh` unless a test drives the supervisor itself. */
  spawnForwarder?: GhForwarderSpawn
  now?: () => number
}

function hookOfRule(rule: AutomationWebhookTrigger | undefined): string | null {
  return rule ? hookIdOfRule(rule.id) : null
}

export class LocalWebhooks {
  private readonly store: LocalWebhookStore
  private readonly ledger: WebhookHostLedger
  private readonly cloudRoutes: WebhookCloudCalls
  private readonly runs: WebhookCallRuns
  private readonly sweep: WebhookRecoverySweep
  private readonly listener: LocalWebhookListener
  private readonly forwarding: LocalWebhookForwarding
  private readonly now: () => number
  /** Where a delivery is admitted: the cap, the stored call and the run, for one hook at a time. */
  private readonly admission: LocalWebhookAdmission

  constructor(private readonly deps: LocalWebhooksDeps) {
    this.now = deps.now ?? Date.now
    this.store = new LocalWebhookStore(deps.userDataPath)
    this.ledger = new WebhookHostLedger(join(deps.userDataPath, LOCAL_WEBHOOK_DIR), () => {
      return LOCAL_LEDGER_ACCOUNT
    })
    this.cloudRoutes = webhookCloudCalls(deps.cloud)
    this.store.load().catch((error: unknown) => {
      console.warn('[webhooks] could not read this computer’s local webhooks', error)
    })
    this.routes = localWebhookRoutes({
      cloud: this.cloudRoutes,
      store: this.store,
      ledger: this.ledger,
      automations: deps.automations.list,
      listener: () => this.listener
    })
    this.runs = new WebhookCallRuns({
      ledger: this.ledger,
      cloud: this.routes,
      automations: deps.automations.list,
      runs: deps.automations.runs,
      botFolder: deps.botFolder,
      runForEvent: deps.runForEvent
    })
    this.sweep = new WebhookRecoverySweep({
      ledger: this.ledger,
      settleRuns: () => this.runs.sweep(),
      reconcileHooks: () => {},
      botFolders: () => []
    })
    this.listener = new LocalWebhookListener({
      userDataPath: deps.userDataPath,
      // The ingress is a hook too, and the only one no automation owns. Matched by id, so a hook that
      // was deleted is a 404 rather than something the ingress token happens to authenticate.
      hook: (hookId) =>
        this.store.hook(hookId) ??
        (this.store.ingress()?.hookId === hookId ? this.store.ingress() : undefined) ??
        undefined,
      taken: (hookId, since) => this.admission.taken(hookId, since),
      deliver: (call) => this.admission.deliver(call),
      urls: () => localWebhookUrls({ store: this.store, listener: () => this.listener }),
      now: deps.now
    })
    this.forwarding = new LocalWebhookForwarding({
      store: this.store,
      automations: deps.automations.list,
      listener: () => this.listener,
      deliver: (call) => this.admission.deliver(call),
      ...(deps.botRepos ? { botRepos: deps.botRepos } : {}),
      ...(deps.botExists ? { botExists: deps.botExists } : {}),
      ...(deps.ghSignIn ? { ghSignIn: deps.ghSignIn } : {}),
      ...(deps.ensureForwarderExtension ? { ensureExtension: deps.ensureForwarderExtension } : {}),
      ...(deps.spawnForwarder ? { spawnForwarder: deps.spawnForwarder } : {}),
      now: this.now
    })
    this.admission = new LocalWebhookAdmission({
      store: this.store,
      ledger: this.ledger,
      runs: this.runs,
      sweep: this.sweep,
      isIngress: (hookId) => this.forwarding.isIngress(hookId),
      fanOut: (call) => this.forwarding.fanOut(call)
    })
  }

  /** Replay and the bind are independent: a call kept before its ack must be offered again after a
   *  restart without waiting on a socket, and an unreadable store must not stop the listener. */
  async start(): Promise<void> {
    await Promise.all([
      this.listener.start().catch((error: unknown) => {
        console.warn('[webhooks] this computer’s local webhook listener did not start', error)
      }),
      this.store
        .load()
        .then(() => {
          this.runs.resume()
          return this.changed()
        })
        .then(() => this.sweep.start())
        .catch((error: unknown) => {
          console.warn('[webhooks] could not replay this computer’s webhook calls', error)
        })
    ])
    this.forwarding.reconcile()
  }

  stop(): void {
    this.runs.stop()
    this.sweep.stop()
    // Quitting stops every forwarder: one left behind streams into a port nothing listens on.
    this.forwarding.stop()
    this.listener.stop()
  }

  /** An automation, a bot or a hook changed: drop what nothing lists any more, then let the sweep follow. */
  async changed(): Promise<void> {
    await this.store.load()
    const now = this.now()
    for (const hook of this.store.hooks()) {
      if (localHookListed(this.deps.automations.list, hook)) {
        await this.store.dropIntent(hook.hookId)
      } else if (!(await this.pending(hook, now))) {
        // Not listed and not waiting on a save: nothing will ever name it.
        await this.dropHook(hook.hookId)
      }
    }
    await this.store.prune(() => true, new Set(this.ledger.calls().map((call) => call.callId)))
    await this.forwarding.refreshSubscriptions()
    this.forwarding.reconcile()
    this.sweep.arm()
  }

  /** Follows what can change which hooks exist: an automation, a bot or a repository edit. */
  attach(events: {
    onClientEvent: (listener: (event: { type: string }) => void) => void
    onBotsWritten: (listener: () => void) => void
  }): void {
    const changed = (): void => {
      this.changed().catch((error: unknown) =>
        console.warn('[webhooks] could not bring this computer’s webhooks up to date', error)
      )
    }
    events.onClientEvent((event) => {
      // A new worktree can put the bot in another repository, which its default repos follow.
      if (
        event.type === 'automationsChanged' ||
        event.type === 'reposChanged' ||
        event.type === 'worktreesChanged'
      ) {
        changed()
      }
    })
    events.onBotsWritten(changed)
    void this.start()
  }

  /** The routes a `WebhookHostService` asks, answered here for a local hook and by the cloud otherwise. */
  readonly routes: WebhookCloudCalls

  /** Whether a new webhook goes here rather than to Orca Cloud: no account, or signed out of it. */
  private cloudMakesHooks(): boolean {
    const cloud = this.deps.cloud()
    return cloud !== null && cloud.status?.() !== 'signed-out'
  }

  /** Whether this computer answers the rule itself, whether or not its hook exists: the ledger is the
   *  source, not the store, since it reads synchronously and a hello is built early. */
  servesLocally(rule: { source: string; id?: string }): boolean {
    if (rule.source !== 'webhook') {
      return false
    }
    const hookId = rule.id ? hookIdOfRule(rule.id) : null
    return hookId ? this.holdsLocally(hookId) : !this.cloudMakesHooks()
  }

  holdsLocally(hookId: string): boolean {
    return this.ledger.hook(hookId) !== undefined
  }

  /** This host's hook tokens, for the one route that shows a URL to its owner. */
  async keyOf(hookId: string): Promise<string | undefined> {
    await this.store.load()
    return this.store.hook(hookId)?.token
  }

  /** The call files this computer's ledger owns, so Orca Cloud's sweep leaves them. */
  callFiles(): ReadonlySet<string> {
    return this.ledger.files()
  }

  /** A cloud that makes hooks answers this, so a cloud with no webhooks still says so: the save is
   *  refused in words, and `bots.list` does not offer webhook.call. Only a host with no cloud falls
   *  back to this computer's listener. */
  advertised(fromHost: () => boolean): boolean {
    return this.cloudMakesHooks() ? fromHost() : this.answersNewWebhooks()
  }

  /** Whether a webhook rule made now would be answered here; what a hello and the CLI need to know. */
  answersNewWebhooks(): boolean {
    return !this.cloudMakesHooks()
  }

  /** Whether the listener holds the port this profile names, so a URL survives a restart. */
  portIsStable(): boolean {
    return this.listener.stable()
  }

  /** The hook ids this computer holds, for the CLI to ask per rule; synchronous, so a hello can too. */
  heldLocally(): string[] {
    return this.ledger.hooks().map((hook) => hook.hookId)
  }

  async settle(
    input: LocalWebhookSettleInput,
    fromHost: (input: LocalWebhookSettleInput) => Promise<LocalWebhookSettleResult>
  ): Promise<LocalWebhookSettleResult> {
    await this.store.load()
    const kept = hookOfRule(input.current ? automationWebhookTrigger(input.current) : undefined)
    const here = kept ? this.holdsLocally(kept) : !this.cloudMakesHooks()
    return here
      ? settleLocally({ store: this.store, ledger: this.ledger, now: this.now }, input)
      : fromHost(input)
  }

  /** A hook minted for an automation whose save has not landed; the cloud's intents have the same grace. */
  private async pending(hook: LocalHook, now: number): Promise<boolean> {
    const intent = this.store.intents().find((entry) => entry.hookId === hook.hookId)
    if (!intent) {
      return false
    }
    if (now - intent.createdAt > LOCAL_MINT_GRACE_MS) {
      await this.store.dropIntent(hook.hookId)
      return false
    }
    return true
  }

  private async dropHook(hookId: string): Promise<void> {
    await this.store.dropHook(hookId)
    this.ledger.dropHook(hookId)
  }

  /** The local GitHub route, as this computer answers the Connectors row that offers its switch. */
  forwardState(): Promise<GhForwardHostState> {
    return this.forwarding.state()
  }

  /** The switch: on subscribes the bot, makes the ingress and starts what its repos need; off releases. */
  setForward(botId: string, on: boolean, repos?: readonly string[]): Promise<GhForwardHostState> {
    return this.forwarding.set(botId, on, repos)
  }
}

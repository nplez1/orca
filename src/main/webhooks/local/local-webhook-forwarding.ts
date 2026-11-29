// The local GitHub route, host-side: one ingress hook no automation owns, one supervised
// `gh webhook forward` per repo (reference-counted across the bots wanting it), and the fan-out that
// turns one delivery into one call per subscribed rule. The switch itself belongs to a bot; the
// transport belongs here, which is why one bot switching off never kills another's events.
import { randomBytes } from 'node:crypto'
import type { Automation } from '../../../shared/automations/automation-definition'
import type { LocalSignIns } from '../../../shared/bots/bot-connectors-view'
import type { GhForwardHostState } from '../../../shared/rpc-contract/webhooks-params'
import { webhookCallView } from '../webhook-call-file'
import { ghEventTargets, githubRepoOfDelivery } from './gh-forward-event-rules'
import {
  GhForwarderSupervisor,
  spawnGhWebhookForward,
  type GhForwarderSpawn
} from './gh-forwarder-supervisor'
import {
  newCallId,
  type LocalWebhookCall,
  type LocalWebhookListener
} from './local-webhook-listener'
import {
  LOCAL_FORWARD_REPOS_MAX,
  type LocalIngress,
  type LocalWebhookStore
} from './local-webhook-store'

export type LocalWebhookForwardingDeps = {
  store: LocalWebhookStore
  automations: () => readonly Automation[]
  listener: () => LocalWebhookListener
  /** One matched call, through the same path an ordinary local hook's delivery takes. */
  deliver: (call: LocalWebhookCall) => Promise<'kept' | 'over_cap' | 'failed'>
  /** The GitHub repos a bot works in: the default a switch with no list of its own subscribes to. */
  botRepos?: (botId: string) => readonly string[]
  /** Whether `gh` is installed and signed in here: the switch's gate. */
  ghSignIn?: () => Promise<LocalSignIns['gh']>
  /** The forwarder's process factory; the real `gh` unless a test drives the supervisor itself. */
  spawnForwarder?: GhForwarderSpawn
  now: () => number
}

export class LocalWebhookForwarding {
  private readonly forwarders: GhForwarderSupervisor
  /** One mint while a second caller asks for the ingress: two hooks would strand the first URL. */
  private ingressMinting: Promise<LocalIngress | null> | null = null

  constructor(private readonly deps: LocalWebhookForwardingDeps) {
    this.forwarders = new GhForwarderSupervisor({
      spawn: deps.spawnForwarder ?? spawnGhWebhookForward,
      url: () => this.ingressUrl()
    })
  }

  /** Whether a delivery arrived at the ingress rather than at a rule's own hook. */
  isIngress(hookId: string): boolean {
    return this.deps.store.ingress()?.hookId === hookId
  }

  stop(): void {
    this.forwarders.stop()
  }

  /**
   * One forwarded delivery, offered to every subscribed bot's rule: each match takes its own call, its
   * own `.untrusted.json` and its own hook's caps, exactly as a delivery to that hook's own URL would.
   * Nothing matched is kept and counted rather than refused: a pipe wired to the wrong repo is then
   * visible in the panel instead of looking like a working switch.
   */
  async fanOut(call: LocalWebhookCall): Promise<'kept' | 'over_cap' | 'failed'> {
    try {
      const view = webhookCallView(call.envelope)
      const targets = ghEventTargets({
        repo: githubRepoOfDelivery(view),
        call: view,
        hooks: this.deps.store.hooks(),
        automations: this.deps.automations(),
        subscriptions: this.deps.store.subscriptions()
      })
      await this.deps.store.countForwarding(targets.length > 0, this.deps.now())
      if (targets.length === 0) {
        return 'kept'
      }
      const verdicts = await Promise.all(
        targets.map((target) =>
          this.deps.deliver({
            hookId: target.hookId,
            callId: newCallId(),
            envelope: call.envelope
          })
        )
      )
      // Over the cap is that rule's answer, not the sender's: another rule may well have taken it.
      return verdicts.includes('kept') || verdicts.includes('over_cap') ? 'kept' : 'failed'
    } catch (error) {
      console.warn('[webhooks] could not fan a forwarded delivery out', error)
      return 'failed'
    }
  }

  /** The repos to forward, and how many bots' switches keep each one. */
  private subscriberCounts(): Map<string, number> {
    const counts = new Map<string, number>()
    for (const subscription of this.deps.store.subscriptions()) {
      for (const repo of subscription.repos) {
        counts.set(repo, (counts.get(repo) ?? 0) + 1)
      }
    }
    return counts
  }

  /** Reconciles what is running with what the switches want; every change event and start ends here. */
  reconcile(): void {
    this.forwarders.reconcile(this.subscriberCounts())
  }

  /**
   * A bot that switched on without naming repos follows the workspaces it works in: a worktree made
   * later in another repository is forwarded on the next repository change, and one whose workspaces
   * are all gone keeps what it had rather than silently forwarding nothing.
   */
  async refreshWorkspaceSubscriptions(): Promise<void> {
    const botRepos = this.deps.botRepos
    if (!botRepos) {
      return
    }
    for (const subscription of this.deps.store.subscriptions()) {
      if (subscription.source !== 'workspaces') {
        continue
      }
      const repos = botRepos(subscription.botId).slice(0, LOCAL_FORWARD_REPOS_MAX)
      if (repos.length === 0 || sameRepos(repos, subscription.repos)) {
        continue
      }
      await this.deps.store.putSubscription({ ...subscription, repos, at: this.deps.now() })
    }
  }

  /**
   * What this computer forwards, as its Connectors row reads it: the switch's gate, each repo's
   * forwarder and who shares it, and how the ingress has been doing. `gh` is asked here because a
   * stale answer would offer a switch that cannot work.
   */
  async state(): Promise<GhForwardHostState> {
    const store = this.deps.store
    await store.load()
    const gh = await (this.deps.ghSignIn?.() ?? Promise.resolve('signed-out' as const))
    const subscriptions = store.subscriptions().map(({ botId, repos, source }) => ({
      botId,
      repos: [...repos],
      source
    }))
    const forwarding = store.forwarding()
    return {
      gh,
      listening: this.ingressUrl() !== null,
      repos: this.forwarders.states().map((forwarder) => ({
        ...forwarder,
        bots: subscriptions
          .filter((subscription) =>
            subscription.repos.some((repo) => repo.toLowerCase() === forwarder.repo.toLowerCase())
          )
          .map((subscription) => subscription.botId)
      })),
      subscriptions,
      unmatched: forwarding.unmatched,
      matched: forwarding.matched
    }
  }

  /**
   * The switch: on subscribes the bot to its repos (or the ones it named), makes the ingress and starts
   * every forwarder whose repo now has a subscriber; off drops it and stops the ones nobody else needs.
   */
  async set(botId: string, on: boolean, repos?: readonly string[]): Promise<GhForwardHostState> {
    const store = this.deps.store
    await store.load()
    if (!on) {
      await store.dropSubscription(botId)
      this.reconcile()
      return this.state()
    }
    const gh = await (this.deps.ghSignIn?.() ?? Promise.resolve('signed-out' as const))
    if (gh !== 'signed-in') {
      // The gate is the same one the row shows: a forwarder cannot authenticate either way.
      throw new Error(gh === 'missing' ? 'gh_missing' : 'gh_signed_out')
    }
    const named = (repos ?? []).flatMap((repo) => (repo.trim() ? [repo.trim()] : []))
    const resolved = named.length > 0 ? named : (this.deps.botRepos?.(botId) ?? [])
    if (resolved.length === 0) {
      throw new Error('no_repos')
    }
    await this.ensureIngress()
    await store.putSubscription({
      botId,
      repos: resolved.slice(0, LOCAL_FORWARD_REPOS_MAX),
      source: named.length > 0 ? 'explicit' : 'workspaces',
      at: this.deps.now()
    })
    this.reconcile()
    return this.state()
  }

  /** The ingress's complete URL, or null while it does not exist or the listener holds no port. */
  private ingressUrl(): string | null {
    const ingress = this.deps.store.ingress()
    const base = ingress ? this.deps.listener().url(ingress.hookId) : null
    return ingress && base ? `${base}/${ingress.token}` : null
  }

  /** The one host-level hook `gh webhook forward` streams into; minted on the first switch that needs it. */
  private ensureIngress(): Promise<LocalIngress | null> {
    const kept = this.deps.store.ingress()
    if (kept) {
      return Promise.resolve(kept)
    }
    this.ingressMinting ??= this.deps.store
      .load()
      .then(async () => {
        const existing = this.deps.store.ingress()
        if (existing) {
          return existing
        }
        const minted: LocalIngress = {
          hookId: `wh_${randomBytes(8).toString('hex')}`,
          token: randomBytes(32).toString('base64url'),
          created: this.deps.now()
        }
        await this.deps.store.putIngress(minted)
        return minted
      })
      .catch((error: unknown) => {
        console.warn('[webhooks] could not make this computer’s forwarding ingress', error)
        return null
      })
      .finally(() => {
        this.ingressMinting = null
      })
    return this.ingressMinting
  }
}

/** Folded and order-free: GitHub repo names compare that way, and the store keeps a list. */
function sameRepos(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) {
    return false
  }
  const folded = new Set(right.map((repo) => repo.toLowerCase()))
  return left.every((repo) => folded.has(repo.toLowerCase()))
}

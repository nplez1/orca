// The local GitHub route, host-side: one ingress hook no automation owns, one supervised
// `gh webhook forward` per repo (reference-counted across the bots wanting it), and the fan-out that
// turns one delivery into one call per subscribed rule. The switch itself belongs to a bot; the
// transport belongs here, which is why one bot switching off never kills another's events.
import { randomBytes } from 'node:crypto'
import { automationWebhookTrigger } from '../../../shared/automation-event-triggers'
import type { Automation } from '../../../shared/automations/automation-definition'
import type { LocalSignIns } from '../../../shared/bots/connectors/bot-connectors-view'
import { hookIdOfRule } from '../../../shared/connector-webhook-contract'
import type { GhForwardHostState } from '../../../shared/rpc-contract/webhooks-params'
import { webhookCallView } from '../webhook-call-file'
import { ghEventTargets, githubRepoOfDelivery } from './gh-forward-event-rules'
import {
  ensureGhWebhookExtension,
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

/** `owner/name`, and nothing else: GitHub's own shape, so a stored list can never fail its own schema. */
const REPO_FULL_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/

export type LocalWebhookForwardingDeps = {
  store: LocalWebhookStore
  automations: () => readonly Automation[]
  /** Just the URL: the ingress is read from the listener, never asked to serve anything here. */
  listener: () => Pick<LocalWebhookListener, 'url'>
  /** One matched call, through the same path an ordinary local hook's delivery takes. */
  deliver: (call: LocalWebhookCall) => Promise<'kept' | 'over_cap' | 'failed'>
  /** The GitHub repos a bot works in: the default a switch with no list of its own subscribes to. */
  botRepos?: (botId: string) => readonly string[]
  /** Whether the bot still exists, so its switch does not outlive it. */
  botExists?: (botId: string) => boolean
  /** Whether `gh` is installed and signed in here: the switch's gate. */
  ghSignIn?: () => Promise<LocalSignIns['gh']>
  /** Installs `gh-webhook` when it is missing; false refuses the switch instead of looping. */
  ensureExtension?: () => Promise<boolean>
  /** The forwarder's process factory; the real `gh` unless a test drives the supervisor itself. */
  spawnForwarder?: GhForwarderSpawn
  now: () => number
}

export class LocalWebhookForwarding {
  private readonly forwarders: GhForwarderSupervisor
  private readonly ensureExtension: () => Promise<boolean>
  /** One mint while a second caller asks for the ingress: two hooks would strand the first URL. */
  private ingressMinting: Promise<LocalIngress | null> | null = null
  /** One install while two switches ask for it. */
  private installing: Promise<boolean> | null = null
  /** Per bot, the newest switch request: a slower one that finishes later must not overwrite it. */
  private readonly attempts = new Map<string, number>()

  constructor(private readonly deps: LocalWebhookForwardingDeps) {
    this.forwarders = new GhForwarderSupervisor({
      spawn: deps.spawnForwarder ?? spawnGhWebhookForward,
      url: () => this.ingressUrl()
    })
    this.ensureExtension = deps.ensureExtension ?? ensureGhWebhookExtension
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
   * visible in the row instead of looking like a working switch.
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
      const verdicts =
        targets.length === 0
          ? []
          : await Promise.all(
              targets.map((target) =>
                this.deps.deliver({
                  hookId: target.hookId,
                  callId: newCallId(),
                  envelope: call.envelope
                })
              )
            )
      // Counted after the calls are taken, and never allowed to drop one: the counter is a report.
      // `unmatched` means no rule wanted it; a matched rule that refused it on its cap was still a match.
      const unmatched = targets.length === 0
      await this.deps.store
        .countForwarding(!unmatched, this.deps.now())
        .catch((error: unknown) => console.warn('[webhooks] could not count a delivery', error))
      // Over the cap is that rule's answer, not the sender's: another rule may well have taken it.
      return verdicts.every((verdict) => verdict === 'failed') && targets.length > 0
        ? 'failed'
        : 'kept'
    } catch (error) {
      console.warn('[webhooks] could not fan a forwarded delivery out', error)
      return 'failed'
    }
  }

  /**
   * The repos to forward, and how many bots' switches keep each one. Folded and deduplicated: two bots
   * naming `StablyAI/orca` and `stablyai/orca` are one repository and must share one transport, or both
   * streams would match both bots' rules and every event would run twice.
   */
  private subscriberCounts(): Map<string, number> {
    const counts = new Map<string, number>()
    for (const subscription of this.deps.store.subscriptions()) {
      const seen = new Set<string>()
      for (const repo of subscription.repos) {
        const key = repo.toLowerCase()
        if (seen.has(key)) {
          continue
        }
        seen.add(key)
        // Keyed by the spelling a bot wrote, because the supervisor aggregates folded keys and keeps
        // the first: `gh --repo=` and the row both want the owner's own capitalisation.
        const known = [...counts].find(([entry]) => entry.toLowerCase() === key)
        counts.delete(known?.[0] ?? repo)
        counts.set(known?.[0] ?? repo, (known?.[1] ?? 0) + 1)
      }
    }
    return counts
  }

  /** Reconciles what is running with what the switches want; every change event and start ends here. */
  reconcile(): void {
    this.forwarders.reconcile(this.subscriberCounts())
  }

  /**
   * A switch that named no repos follows the workspaces its bot works in, and a bot that is gone takes
   * its switch with it: otherwise a deleted bot's forwarder runs forever with no control to stop it.
   */
  async refreshSubscriptions(): Promise<void> {
    const dropped = [...this.deps.store.subscriptions()]
      .filter((subscription) => this.deps.botExists && !this.deps.botExists(subscription.botId))
      .map((subscription) => subscription.botId)
    if (dropped.length > 0) {
      await this.deps.store.pruneSubscriptions((botId) => !dropped.includes(botId))
    }
    const botRepos = this.deps.botRepos
    if (!botRepos) {
      return
    }
    for (const subscription of this.deps.store.subscriptions()) {
      if (subscription.source !== 'workspaces') {
        continue
      }
      const repos = validRepos(botRepos(subscription.botId))
      // A bot whose workspaces are all gone keeps what it had rather than forwarding nothing.
      if (repos.length === 0) {
        continue
      }
      // Written only while it is still this bot's workspaces subscription: a switch-off mid-pass wins.
      await this.deps.store.updateSubscription(subscription.botId, repos, this.deps.now())
    }
  }

  /**
   * What this computer forwards, as its Connectors row reads it: the switch's gate, each repo's
   * forwarder and who shares it, and how the ingress has been doing. `gh` is asked here because a
   * stale answer would offer a switch that cannot work, and `cloudRules` is counted because rules
   * Orca Cloud runs never reach this ingress — the row has to say so rather than match nothing.
   */
  async state(): Promise<GhForwardHostState> {
    const store = this.deps.store
    await store.load()
    const gh = (await this.deps.ghSignIn?.()) ?? 'signed-out'
    const subscriptions = store.subscriptions().map(({ botId, repos, source }) => ({
      botId,
      repos: [...repos],
      source
    }))
    const forwarding = store.forwarding()
    const botIds = subscriptions.map((subscription) => subscription.botId)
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
      matched: forwarding.matched,
      cloudRules: this.cloudRules(botIds)
    }
  }

  /** The rules this computer cannot take, per bot: a `webhook.call` whose hook it does not hold. */
  private cloudRules(botIds: readonly string[]): number {
    const held = new Set(this.deps.store.hooks().map((hook) => hook.hookId))
    return this.deps.automations().filter((automation) => {
      const rule = automationWebhookTrigger(automation)
      const hookId = rule ? hookIdOfRule(rule.id) : null
      return (
        hookId !== null &&
        !held.has(hookId) &&
        (botIds.length === 0 || botIds.includes(automation.bot?.botId ?? ''))
      )
    }).length
  }

  /**
   * The switch: on subscribes the bot to its repos (or the ones it named), makes the ingress and starts
   * every forwarder whose repo now has a subscriber; off drops it and stops the ones nobody else needs.
   *
   * A bot that has not worked in a repo yet is switched on with no repos rather than refused: the switch
   * is the owner's intent, and a `workspaces` subscription is re-read on every change, so the first repo
   * the bot works in fills itself in without a second toggle.
   */
  async set(botId: string, on: boolean, repos?: readonly string[]): Promise<GhForwardHostState> {
    const store = this.deps.store
    await store.load()
    // The caller's name for this bot, so a switch-off or a second toggle that lands while an install
    // is running wins: a late write never turns back on what the owner has already turned off.
    const attempt = (this.attempts.get(botId) ?? 0) + 1
    this.attempts.set(botId, attempt)
    if (!on) {
      await store.dropSubscription(botId)
      this.reconcile()
      return this.state()
    }
    if (this.deps.botExists && !this.deps.botExists(botId)) {
      // A switch for a bot that does not exist would forward forever with no control over it.
      throw new Error('bot_not_found')
    }
    const gh = await (this.deps.ghSignIn?.() ?? Promise.resolve('signed-out' as const))
    if (gh !== 'signed-in') {
      // The gate is the same one the row shows: a forwarder cannot authenticate either way.
      throw new Error(gh === 'missing' ? 'gh_missing' : 'gh_signed_out')
    }
    // The spec's one-click promise: installing the extension is Orca's job, not the owner's. The
    // install is shared, so two bots switched on together run it once and both wait on the same answer.
    const ready = await this.extensionReady()
    if (!ready) {
      throw new Error('gh_webhook_missing')
    }
    const named = repos === undefined ? null : validRepos(repos)
    if (repos !== undefined && named !== null) {
      // Named repos keep their order but collapse duplicates; anything that is not `owner/name` after
      // trimming is a refusal, so a caller never gets a list they did not ask for.
      const distinct = new Set(
        repos.flatMap((repo) => (repo.trim() ? [repo.trim().toLowerCase()] : []))
      )
      if (named.length !== distinct.size) {
        throw new Error('invalid_repos')
      }
    }
    if (named !== null && named.length === 0) {
      // A caller that named no repo asked for forwarding with nothing behind it, and an explicit
      // subscription is never re-read, so it would stay on forever: refuse it. An empty *derived* list
      // is the bot's own state, and fills itself in.
      throw new Error('no_repos')
    }
    const resolved = named ?? validRepos(this.deps.botRepos?.(botId) ?? [])
    if (!(await this.ensureIngress())) {
      // A switch that is on with no ingress forwards into nothing: refuse it and keep the toggle off.
      throw new Error('forwarding_unavailable')
    }
    if (this.attempts.get(botId) !== attempt) {
      // A newer toggle landed while the install ran; that one decides.
      return this.state()
    }
    if (this.deps.botExists && !this.deps.botExists(botId)) {
      return this.state()
    }
    await store.putSubscription({
      botId,
      repos: resolved,
      source: named === null ? 'workspaces' : 'explicit',
      at: this.deps.now()
    })
    this.reconcile()
    return this.state()
  }

  /** One install at a time, however many switches ask: `gh extension install` twice is a refusal. */
  private extensionReady(): Promise<boolean> {
    this.installing ??= this.ensureExtension().finally(() => {
      this.installing = null
    })
    return this.installing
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

/**
 * The repos a switch may hold: `owner/name`, trimmed, folded-unique, capped. Anything else is refused
 * here rather than stored and then refused by the store's own schema, which would fail the whole file.
 */
function validRepos(repos: readonly string[]): string[] {
  const kept: string[] = []
  const seen = new Set<string>()
  for (const repo of repos) {
    const trimmed = repo.trim()
    const key = trimmed.toLowerCase()
    if (!REPO_FULL_NAME.test(trimmed) || seen.has(key)) {
      continue
    }
    seen.add(key)
    kept.push(trimmed)
    if (kept.length >= LOCAL_FORWARD_REPOS_MAX) {
      break
    }
  }
  return kept
}

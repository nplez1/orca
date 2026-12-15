/* eslint-disable max-lines -- Why: upstream-owned file from the 2026-12 sync (upstream e7e41da89 has 336 lines, budget 300); the fork's delta takes it to 370. Exempted rather than split, per LOCAL-PATCHES.md section local(lint). */
import { RateLimitServiceFetchQueue } from './service-fetch-queue'
import {
  collectActiveProviderStates,
  computeNextFailureRetryAt,
  dueScheduledFailureRetryProviders,
  failureRetryThrottleMs,
  planActiveWindowRefresh,
  shouldRefreshAntigravityReading
} from './service-poll-scheduler'
import {
  canBootstrapVisibleRateLimitWindow,
  isCodexFullGateRecent,
  isWatchedRateLimitWindow
} from './service-window-lifecycle'
import { providerDisabledUsageSnapshot } from './disabled-usage-snapshot'
import {
  DEFERRED_STARTUP_ACTIVE_REFRESH_MS,
  normalizePollingInterval,
  type ActiveProviderState,
  type ActiveRateLimitProvider,
  type ActiveWindowRefreshPlan
} from './service-types'
import type { ProviderRateLimits } from '../../../shared/agent-usage/rate-limits/rate-limit-types'

export abstract class RateLimitServicePolling extends RateLimitServiceFetchQueue {
  setPollingInterval(ms: number): void {
    this.pollInterval = normalizePollingInterval(ms)
    this.pollScheduler.clear()
    this.pollScheduler.markRegularPoll(Date.now())
    this.syncPollTimer()
  }

  protected override onFetchQueueSettled(): void {
    this.syncPollTimer()
  }

  protected syncPollTimer(): void {
    this.pollScheduler.sync({
      isStopped: () => this.publicationStopped,
      isWatched: () => this.shouldTimerPoll(),
      pollInterval: this.pollInterval,
      nextFailureRetryAt: (now) =>
        computeNextFailureRetryAt({
          now,
          fetchThrewAt: this.fetchThrewAt,
          isWithinRefetchLimit: (since) => this.isWithinRefetchLimit(since),
          activeProviders: this.getActiveProviderState(),
          isRetryAfterActive: (limits) => this.retryAfterBlocksAutomaticRefresh(limits),
          shouldSkipAutomatedFetch: (provider, limits) =>
            this.shouldSkipAutomatedFetch(provider, limits),
          isAntigravityLaneBusy: this.isAntigravityLaneBusy(),
          isFetching: this.isFetching,
          streaks: this.activeFailureStreakByProvider,
          lastRetryAt: this.lastActiveFailureRetryAtByProvider
        }),
      onRegularPoll: () => this.fetchAll(),
      onFailureRetry: () => this.runScheduledFailureRetries(),
      resync: () => this.syncPollTimer()
    })
  }

  protected stopTimer(): void {
    this.pollScheduler.stop()
  }

  protected scheduleDeferredStartupRefresh(): void {
    this.clearDeferredStartupRefresh()
    this.deferredStartupRefreshTimer = setTimeout(() => {
      this.deferredStartupRefreshTimer = null
      // fork-comment-ok: LOCAL(nplez1) — the fork's startup gate, not upstream's; see `shouldTimerPoll`.
      void this.refreshIfPolling({ allowVisibleBootstrap: true })
    }, DEFERRED_STARTUP_ACTIVE_REFRESH_MS)
  }

  protected clearDeferredStartupRefresh(): void {
    clearTimeout(this.deferredStartupRefreshTimer ?? undefined)
    this.deferredStartupRefreshTimer = null
  }

  protected canBootstrapVisibleWindow(): boolean {
    return canBootstrapVisibleRateLimitWindow(this.mainWindow, this.getActiveProviderState())
  }

  // fork-comment-ok: the fork polls an unwatched desktop window; see LOCAL-PATCHES.md `local(usage)`.
  // Why a superset of `shouldBackgroundPoll`, not a second body: the clock also runs for a window
  // nobody focused, and every state that passes the foreground gate below passes this one too, so the
  // clock's question and a return's cannot answer differently.
  protected shouldTimerPoll(): boolean {
    return this.shouldBackgroundPoll() || Boolean(this.mainWindow && !this.mainWindow.isDestroyed())
  }

  /** The owner-return gate is the foreground gate, so it delegates rather than restating it. */
  protected isUsageWatched(): boolean {
    return this.shouldBackgroundPoll()
  }

  protected shouldBackgroundPoll(): boolean {
    return isWatchedRateLimitWindow(this.usageViewers, this.mainWindow)
  }

  protected getActiveProviderState(): ActiveProviderState[] {
    // fork-comment-ok: switched-off providers are fork-only, so this rationale has no upstream home.
    // A switched-off slot is null on every push, so including it refetches everything on focus.
    const disabled = new Set<string>(this.disabledUsageProviderIds())
    // A hidden Muse meter keeps an idle snapshot, which must not force a full refresh on every focus.
    const museEnabled = !this.providerUsageGate.hasDisabledMuseOverride()
    const forkStates: ActiveProviderState[] = (
      [
        ['fireworks', this.state.fireworks],
        ['deepinfra', this.state.deepinfra]
      ] as const
    )
      .filter(([provider]) => this.isProviderActiveForPolling(provider))
      .map(([provider, limits]) => ({ provider, limits }))
    return [
      ...collectActiveProviderStates(
        this.state,
        (provider) => this.isProviderActiveForPolling(provider),
        this.isClaudeOAuthUsageEnabled()
      ),
      ...forkStates
    ].filter(({ provider }) => (provider !== 'muse' || museEnabled) && !disabled.has(provider))
  }

  /** When a provider's reading was last checked; Claude counts its last completed check. */
  protected providerCheckedAt(
    provider: ActiveRateLimitProvider,
    limits: ProviderRateLimits
  ): number | null {
    return provider === 'claude' ? this.lastClaudeCheckCompletedAt : limits.updatedAt
  }

  /** Whether a failing provider's backoff allows another automatic read now. */
  protected failureRetryDue(provider: ActiveRateLimitProvider, now: number): boolean {
    const throttleMs = failureRetryThrottleMs(
      provider,
      this.activeFailureStreakByProvider[provider]
    )
    const elapsed = now - this.lastActiveFailureRetryAtByProvider[provider]
    return elapsed < 0 || elapsed >= throttleMs
  }

  protected getActiveWindowRefreshPlan(now: number): ActiveWindowRefreshPlan {
    return planActiveWindowRefresh({
      now,
      activeProviders: this.getActiveProviderState(),
      codexGateIsRecent: (limits) =>
        isCodexFullGateRecent(
          this.lastCodexFullGate,
          this.codexFetchGeneration,
          this.codexFetchTarget,
          limits,
          now
        ),
      isAntigravityLaneBusy: this.isAntigravityLaneBusy(),
      shouldSkipAutomatedFetch: (provider, limits) =>
        this.shouldSkipAutomatedFetch(provider, limits),
      providerCheckedAt: (provider, limits) => this.providerCheckedAt(provider, limits),
      isRetryAfterActive: (limits) => this.retryAfterBlocksAutomaticRefresh(limits),
      failureRetryDue: (provider) => this.failureRetryDue(provider, now)
    })
  }

  protected async runActiveWindowRefreshPlan(plan: ActiveWindowRefreshPlan): Promise<void> {
    if (plan.kind === 'none' || this.isWithinRefetchLimit(this.fetchThrewAt)) {
      return
    }
    if (plan.kind === 'full') {
      const now = Date.now()
      for (const { provider: p, limits } of this.getActiveProviderState()) {
        const ready = p === 'antigravity' ? !this.isAntigravityLaneBusy() : !this.isFetching
        if (ready && limits?.status === 'error' && !this.shouldSkipAutomatedFetch(p, limits)) {
          this.lastActiveFailureRetryAtByProvider[p] = now
        }
      }
      await this.fetchAll({ startedAt: now })
      return
    }
    const sharedProviders = plan.providers.filter((provider) => provider !== 'antigravity')
    if (plan.providers.includes('antigravity') && !this.isAntigravityLaneBusy()) {
      this.lastActiveFailureRetryAtByProvider.antigravity = Date.now()
      void this.fetchAntigravityOnly().catch(() => {})
    }
    if (sharedProviders.length === 0 || this.isFetching) {
      if (this.isFetching && sharedProviders.includes('kimi') && this.state.kimi === null) {
        void this.fetchMissingKimiUsage().catch(() => {})
      }
      return
    }
    const now = Date.now()
    sharedProviders.forEach((provider) => {
      this.lastActiveFailureRetryAtByProvider[provider] = now
    })
    const singleFetchers: Partial<Record<ActiveRateLimitProvider, () => Promise<void>>> = {
      claude: () => this.fetchClaudeOnly(),
      codex: () => this.fetchCodexOnly(),
      kimi: () => this.fetchKimiOnly(),
      grok: () => this.fetchGrokOnly()
    }
    for (const provider of sharedProviders) {
      await singleFetchers[provider]?.()
    }
  }

  reconcileProviderUsage(options: { triggerRefresh?: boolean } = {}): boolean {
    return this.reconcileProviderUsageInternal({ ...options, queueKimiWhileFetching: false })
      .reEnabled
  }

  protected reconcileProviderUsageInternal(
    options: { triggerRefresh?: boolean; queueKimiWhileFetching?: boolean } = {}
  ): { reEnabled: boolean; sharedReEnabled: boolean; antigravityReEnabled: boolean } {
    const res = this.providerUsageGate.reconcileState(this.state, this.usageViewers > 0, (p) => {
      this.activeFailureStreakByProvider[p] = 0
      if (p === 'kimi') {
        this.clearQueuedKimiFetch()
      } else if (p === 'antigravity') {
        this.antigravityFetchQueued = null
        this.antigravityFetchStartedAt = 0
        this.antigravityTargetUsageReads.abortAll()
        this.antigravityInFlightAborted ||= this.isAntigravityFetching
      }
    })
    if (res.stateChanged) {
      this.updateState(res.nextState)
    }
    this.syncPollTimer()
    if (this.shouldBackgroundPoll()) {
      const now = Date.now()
      const trigger = options.triggerRefresh !== false
      if (trigger && res.antigravityReEnabled) {
        this.triggerAntigravityLaneRefresh(now)
      }
      if (trigger && (res.sharedReEnabled || res.configuredOnlyChanged)) {
        if (this.isFetching) {
          if (res.configuredOnlyChanged || this.getActiveWindowRefreshPlan(now).kind !== 'none') {
            this.fullFetchQueued ??= { force: false }
          }
        } else {
          void (res.configuredOnlyChanged ? this.fetchAll() : this.refreshIfWatched()).catch(
            () => {}
          )
        }
      } else if (
        !res.sharedReEnabled &&
        !res.configuredOnlyChanged &&
        res.kimiReEnabled &&
        (trigger || (options.queueKimiWhileFetching !== false && this.isFetching)) &&
        this.shouldRefreshProviderNow('kimi', now)
      ) {
        void this.fetchMissingKimiUsage().catch(() => {})
      }
    }
    return res
  }

  protected override canRunQueuedKimiFetch(): boolean {
    return this.shouldBackgroundPoll() && this.shouldRefreshProviderNow('kimi', Date.now())
  }

  protected shouldRefreshAntigravityNow(now: number): boolean {
    return this.shouldRefreshProviderNow('antigravity', now)
  }

  private shouldRefreshProviderNow(provider: 'antigravity' | 'kimi', now: number): boolean {
    const limits = this.state[provider]
    return shouldRefreshAntigravityReading({
      active: this.isProviderActiveForPolling(provider),
      limits,
      now,
      shouldSkipAutomatedFetch: this.shouldSkipAutomatedFetch(provider, limits),
      checkedAt: limits ? this.providerCheckedAt(provider, limits) : null,
      isRetryAfterActive: this.isRetryAfterActive(limits),
      failureRetryDue: this.failureRetryDue(provider, now)
    })
  }

  protected triggerAntigravityLaneRefresh(now: number): void {
    if (!this.shouldRefreshAntigravityNow(now) || this.isAntigravityLaneBusy()) {
      return
    }
    if (this.state.antigravity?.status === 'error') {
      this.lastActiveFailureRetryAtByProvider.antigravity = now
    }
    void this.fetchAntigravityOnly().catch(() => {})
  }

  private async runScheduledFailureRetries(): Promise<void> {
    if (!this.shouldBackgroundPoll() || this.publicationStopped) {
      return
    }
    const now = Date.now()
    const providers = dueScheduledFailureRetryProviders({
      activeProviders: this.getActiveProviderState(),
      isRetryAfterActive: (limits) => this.retryAfterBlocksAutomaticRefresh(limits),
      shouldSkipAutomatedFetch: (p, limits) => this.shouldSkipAutomatedFetch(p, limits),
      failureRetryDue: (p) => this.failureRetryDue(p, now)
    })
    if (providers.length > 0) {
      await this.runActiveWindowRefreshPlan({ kind: 'providers', providers })
    }
  }

  protected refreshChangedCredentialProviders(isAllowed = (): boolean => true): Promise<void> {
    const canContinue = (): boolean => !this.publicationStopped && isAllowed()
    return this.credentialChangeWatcher.refreshAndDispatch({
      getLimits: (p) => this.state[p],
      canContinue,
      isEligible: (p) =>
        canContinue() &&
        this.isProviderActiveForPolling(p) &&
        (p !== 'claude' || this.isClaudeOAuthUsageEnabled()) &&
        !this.isRetryAfterActive(this.state[p]) &&
        !this.shouldSkipAutomatedFetch(p, this.state[p]),
      resetBackoff: (p, now) => {
        this.activeFailureStreakByProvider[p] = 0
        this.lastActiveFailureRetryAtByProvider[p] = now
      },
      canDeferToFullPlan: (now) =>
        !this.isFetching &&
        !this.isWithinRefetchLimit(this.fetchThrewAt) &&
        this.getActiveWindowRefreshPlan(now).kind === 'full',
      fetchProvider: (p) =>
        p === 'claude'
          ? this.fetchClaudeOnly({ force: true })
          : p === 'codex'
            ? this.fetchCodexOnly({ force: true })
            : this.fetchKimiOnly({ force: true })
    })
  }

  // fork-comment-ok: the CLI probe answers without the endpoint, so its Retry-After cannot stop the lane.
  private retryAfterBlocksAutomaticRefresh(limits: ProviderRateLimits | null): boolean {
    if (!this.isRetryAfterActive(limits)) {
      return false
    }
    return limits === null || !this.canRefreshThroughRetryAfter(limits.provider)
  }

  protected async refreshIfWatched(options?: { allowVisibleBootstrap?: boolean }): Promise<void> {
    await this.refreshActiveWindowWhen(
      () =>
        this.shouldBackgroundPoll() ||
        (options?.allowVisibleBootstrap === true && this.canBootstrapVisibleWindow())
    )
  }

  // fork-comment-ok: the startup read is the fork's; an unfocused window at first paint still reads.
  protected async refreshIfPolling(options?: { allowVisibleBootstrap?: boolean }): Promise<void> {
    await this.refreshActiveWindowWhen(
      () =>
        this.shouldTimerPoll() ||
        (options?.allowVisibleBootstrap === true && this.canBootstrapVisibleWindow())
    )
  }

  private async refreshActiveWindowWhen(isAllowed: () => boolean): Promise<void> {
    if (isAllowed()) {
      await this.refreshChangedCredentialProviders(isAllowed)
      if (!this.publicationStopped && isAllowed()) {
        await this.runActiveWindowRefreshPlan(this.getActiveWindowRefreshPlan(Date.now()))
      }
    }
  }

  invalidateDeepSeekCredentialState(): void {
    this.providerUsageGate.clearSuspendedReading('deepseek')
    this.deepseekFetchGeneration += 1
    this.updateState({
      ...this.state,
      deepseek: this.isProviderUsageEnabled('deepseek')
        ? this.withFetchingStatus(null, 'deepseek')
        : providerDisabledUsageSnapshot('deepseek')
    })
  }
}

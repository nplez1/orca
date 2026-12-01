import { RateLimitServiceFullCycleApplication } from './service-full-cycle-application'
import { fetchActiveClaudeRateLimits } from '../providers/claude/claude-active-usage-fetch'
import { fetchGrokRateLimits } from '../providers/grok/grok-fetcher'
import { readGrokAuthSession } from '../providers/grok/grok-auth'
import { fetchAntigravityReadingForTarget } from './antigravity-reading-fetch'
import { providerDisabledUsageSnapshot } from './disabled-usage-snapshot'
import { hasKnownProvenanceChange } from './service-result-policy'
import { localAccountRuntimeTargetKey } from '../../../shared/agent-accounts/local-account-runtime'
import type { ProviderRateLimits } from '../../../shared/agent-usage/rate-limits/rate-limit-types'

export abstract class RateLimitServiceProviderCycles extends RateLimitServiceFullCycleApplication {
  protected async runFetchCodexOnlyCycle(
    signal: AbortSignal,
    options?: { allowDisabled?: boolean }
  ): Promise<void> {
    if (signal.aborted) {
      return
    }
    const allowDisabled = options?.allowDisabled === true
    // Why: a disabled provider is never polled; clear any prior reading and stop.
    if (
      this.isUsageProviderDisabled('codex') ||
      (!allowDisabled && !this.isProviderUsageEnabled('codex'))
    ) {
      this.updateState({ ...this.state, codex: providerDisabledUsageSnapshot('codex') })
      return
    }
    const codexProviderSignal = this.providerUsageAbortSignal('codex')
    const codexSignal = allowDisabled ? signal : AbortSignal.any([signal, codexProviderSignal])
    const codexTarget = this.codexFetchTarget
    const codexGeneration = this.codexFetchGeneration
    const codexHome = await this.resolveCodexHome(codexTarget)
    // Why: return before the "fetching" mark — a skipped cycle never settles it (#STA-4422).
    if (codexHome.skip) {
      if (
        codexGeneration === this.codexFetchGeneration &&
        this.state.codex?.status === 'fetching'
      ) {
        this.updateState({ ...this.state, codex: null })
      }
      return
    }
    if (!allowDisabled && (codexProviderSignal.aborted || !this.isProviderUsageEnabled('codex'))) {
      return
    }
    const codexHomePath = codexHome.homePath
    const codexProvenance = this.getCodexProvenance(codexTarget, codexHomePath)
    const previousState = this.state

    this.updateState({
      ...previousState,
      codex: this.withFetchingStatus(previousState.codex, 'codex')
    })

    const missingWslCodexHome = codexHomePath
      ? null
      : this.getMissingWslCodexHomeResult(codexTarget)
    const codex = await (
      missingWslCodexHome
        ? Promise.resolve(missingWslCodexHome)
        : import('../providers/codex/codex-fetcher').then(({ fetchCodexRateLimits }) =>
            codexSignal.aborted
              ? providerDisabledUsageSnapshot('codex')
              : fetchCodexRateLimits({
                  codexHomePath,
                  readingAccount: codexHome.readingAccount,
                  networkProxySettings: this.networkProxySettingsResolver?.(),
                  signal: codexSignal
                })
          )
    ).catch((err): ProviderRateLimits => ({
      provider: 'codex',
      session: null,
      weekly: null,
      updatedAt: Date.now(),
      error: err instanceof Error ? err.message : 'Unknown error',
      status: 'error'
    }))

    if (
      signal.aborted ||
      (!allowDisabled && (codexProviderSignal.aborted || !this.isProviderUsageEnabled('codex')))
    ) {
      return
    }

    const latestCodexHome = await this.resolveCodexHome(codexTarget)
    if (
      signal.aborted ||
      (!allowDisabled && (codexProviderSignal.aborted || !this.isProviderUsageEnabled('codex')))
    ) {
      return
    }
    if (latestCodexHome.skip && codexGeneration === this.codexFetchGeneration) {
      this.updateState({
        ...this.state,
        codex: previousState.codex?.status === 'fetching' ? null : previousState.codex
      })
      return
    }
    const shouldApplyCodex =
      !latestCodexHome.skip &&
      codexGeneration === this.codexFetchGeneration &&
      codexProvenance === this.getCodexProvenance(codexTarget, latestCodexHome.homePath)

    if (shouldApplyCodex) {
      this.trackActiveFailureStreak('codex', codex)
      this.rememberUsageReadingAccount('codex', codexTarget, codexHomePath, codexProvenance)
    }
    this.updateState({
      ...this.state,
      codex: shouldApplyCodex ? this.applyStalePolicy(codex, previousState.codex) : this.state.codex
    })
  }

  protected async runFetchClaudeOnlyCycle(
    signal: AbortSignal,
    options?: { force?: boolean; allowDisabled?: boolean }
  ): Promise<void> {
    if (signal.aborted) {
      return
    }
    const allowDisabled = options?.allowDisabled === true
    // Why: a disabled provider is never polled; clear any prior reading and stop.
    if (
      this.isUsageProviderDisabled('claude') ||
      (!allowDisabled && !this.isProviderUsageEnabled('claude'))
    ) {
      this.updateState({ ...this.state, claude: providerDisabledUsageSnapshot('claude') })
      return
    }
    const claudeProviderSignal = this.providerUsageAbortSignal('claude')
    const claudeSignal = allowDisabled
      ? AbortSignal.any([signal, this.claudeUsageAbortController.signal])
      : AbortSignal.any([signal, this.claudeUsageAbortController.signal, claudeProviderSignal])
    // Why: skip automated Claude fetches while a Retry-After window is open or a live session feed is fresher than the OAuth poll would be.
    if (!options?.force && this.shouldSkipAutomatedFetch('claude', this.state.claude)) {
      return
    }
    const oauthEnabled = this.isClaudeOAuthUsageEnabled()
    const claudeTarget = this.claudeFetchTarget
    // Why: capture before the resolver await so an account switch during it invalidates both the snapshot and the state apply.
    const claudeGeneration = this.claudeFetchGeneration
    const claudeAuthPreparation = await this.claudeAuthPreparationResolver?.(claudeTarget)
    if (
      signal.aborted ||
      (!allowDisabled &&
        (claudeProviderSignal.aborted || !this.isProviderUsageEnabled('claude'))) ||
      claudeGeneration !== this.claudeFetchGeneration
    ) {
      return
    }
    this.rememberClaudeAuthSnapshot(claudeAuthPreparation, claudeGeneration, claudeTarget)
    // After the snapshot: statusLine posts are dropped until one names the selected account.
    if (!oauthEnabled || !this.isClaudeOAuthUsageEnabled()) {
      this.updateState({ ...this.state, claude: this.claudeUsageWithoutOAuth() })
      return
    }
    const claudeProvenance = claudeAuthPreparation?.provenance ?? 'system'
    const previousState = this.state

    this.updateState({
      ...previousState,
      claude: this.withFetchingStatus(previousState.claude, 'claude')
    })

    const claude = await fetchActiveClaudeRateLimits({
      authPreparation: claudeAuthPreparation,
      allowPtyFallback: this.shouldAllowClaudePtyFallback(claudeAuthPreparation),
      allowUsagePanelSupplement: this.shouldAllowClaudeUsagePanelSupplement(),
      usageEndpointRetryAtMs: options?.force
        ? null
        : (previousState.claude?.usageMetadata?.retryAtMs ?? null),
      networkProxySettings: this.networkProxySettingsResolver?.(),
      signal: claudeSignal
    }).catch((err): ProviderRateLimits => ({
      provider: 'claude',
      session: null,
      weekly: null,
      updatedAt: Date.now(),
      error: err instanceof Error ? err.message : 'Unknown error',
      status: 'error'
    }))

    if (
      signal.aborted ||
      (!allowDisabled && (claudeProviderSignal.aborted || !this.isProviderUsageEnabled('claude')))
    ) {
      return
    }

    const latestClaudeAuthPreparation = await this.claudeAuthPreparationResolver?.(claudeTarget)
    if (
      signal.aborted ||
      (!allowDisabled && (claudeProviderSignal.aborted || !this.isProviderUsageEnabled('claude')))
    ) {
      return
    }
    const latestClaudeProvenance = latestClaudeAuthPreparation?.provenance ?? 'system'
    const shouldApplyClaude =
      claudeGeneration === this.claudeFetchGeneration &&
      claudeProvenance === latestClaudeProvenance &&
      this.isSameClaudeTarget(claudeTarget, this.claudeFetchTarget)

    if (shouldApplyClaude) {
      this.trackActiveFailureStreak('claude', claude)
      const home = claudeAuthPreparation?.configDir
      this.rememberUsageReadingAccount('claude', claudeTarget, home, claudeProvenance)
    }
    this.updateState({
      ...this.state,
      claude: shouldApplyClaude
        ? this.resolveClaudeFetchApply(claude, previousState.claude)
        : this.state.claude
    })
  }

  protected async runFetchGrokOnlyCycle(
    signal: AbortSignal,
    options?: { force?: boolean }
  ): Promise<void> {
    if (signal.aborted) {
      return
    }
    // Why: a disabled provider is never polled; clear any prior reading and stop.
    if (this.isUsageProviderDisabled('grok')) {
      this.grokAuthConfigured = false
      this.updateState(this.state)
      return
    }
    if (!options?.force && !this.isProviderUsageEnabled('grok')) {
      return
    }
    const grokProviderSignal = this.providerUsageAbortSignal('grok')
    const grokSignal = options?.force ? signal : AbortSignal.any([signal, grokProviderSignal])
    const previousState = this.state
    const grokAuthReadResult = readGrokAuthSession()
    this.grokAuthConfigured = grokAuthReadResult.status === 'ok'

    this.updateState({
      ...previousState,
      grok: this.withFetchingStatus(previousState.grok, 'grok')
    })

    const grok = await fetchGrokRateLimits({
      signal: grokSignal,
      authReadResult: grokAuthReadResult
    }).catch((err): ProviderRateLimits => ({
      provider: 'grok',
      session: null,
      weekly: null,
      updatedAt: Date.now(),
      error: err instanceof Error ? err.message : 'Unknown error',
      status: 'error'
    }))

    if (
      signal.aborted ||
      (!options?.force && (grokProviderSignal.aborted || !this.isProviderUsageEnabled('grok')))
    ) {
      return
    }

    this.trackActiveFailureStreak('grok', grok)
    this.updateState({
      ...this.state,
      grok: this.applyStalePolicy(grok, previousState.grok)
    })
  }

  protected async runFetchAntigravityOnlyCycle(
    signal: AbortSignal,
    options?: { force?: boolean }
  ): Promise<void> {
    if (signal.aborted) {
      return
    }
    if (this.isUsageProviderDisabled('antigravity') || !this.isAntigravityUsageEnabled()) {
      if (this.state.antigravity !== null) {
        this.updateState({ ...this.state, antigravity: null })
      }
      return
    }
    if (!options?.force && this.shouldSkipAutomatedFetch('antigravity', this.state.antigravity)) {
      return
    }
    const generation = this.antigravityFetchGeneration
    const target = this.antigravityFetchTarget
    const targetKey = localAccountRuntimeTargetKey(target)
    const previousAntigravity = this.state.antigravity
    this.antigravityFetchStartedAt = Date.now()
    this.updateState({
      ...this.state,
      antigravity: this.withFetchingStatus(previousAntigravity, 'antigravity')
    })

    const antigravity = await fetchAntigravityReadingForTarget({
      signal,
      target,
      targetKey,
      networkProxySettings: this.networkProxySettingsResolver?.(),
      isStillValid: () =>
        !signal.aborted &&
        this.isAntigravityUsageEnabled() &&
        generation === this.antigravityFetchGeneration &&
        localAccountRuntimeTargetKey(this.antigravityFetchTarget) === targetKey
    })

    if (
      !antigravity ||
      signal.aborted ||
      !this.isAntigravityUsageEnabled() ||
      generation !== this.antigravityFetchGeneration ||
      localAccountRuntimeTargetKey(this.antigravityFetchTarget) !== targetKey
    ) {
      return
    }
    this.trackActiveFailureStreak('antigravity', antigravity)
    this.updateState({
      ...this.state,
      antigravity: hasKnownProvenanceChange(previousAntigravity, antigravity)
        ? antigravity
        : this.applyStalePolicy(antigravity, previousAntigravity)
    })
  }
}

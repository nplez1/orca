/* eslint-disable max-lines -- Why: upstream-owned and at its budget; the fork's +20-line delta rides inside it, and splitting costs a permanent sync hunk. */
import { prepareForkProviderCycle } from '../fork/fork-provider-cycle'
import { RateLimitServiceCycleFetchState } from './service-cycle-fetch-state'
import { readGrokAuthSession } from '../providers/grok/grok-auth'
import type { FetchAllCyclePrepared } from './full-cycle-prepared'
import type { GatedUsageProvider } from './service-types'
import { resolveZcodePlanCredential } from './full-cycle-start-state'
import {
  hasOpenCodeGoConfiguredCredential,
  hasZcodeConfiguredCredential
} from './provider-usage-gate'
import {
  applyOpenCodeGoApiKeyErrorFallback,
  EMPTY_MINIMAX_CONFIG_RESULT,
  EMPTY_OPENCODE_GO_CONFIG,
  EMPTY_ZCODE_PLAN_CONFIG_RESULT,
  hashMiniMaxConfig,
  hashOpenCodeGoConfig,
  hashZcodePlanConfig,
  startFullCycleProviderFetches
} from './service-full-cycle-fetchers'

export abstract class RateLimitServiceFullCyclePreparation extends RateLimitServiceCycleFetchState {
  protected async prepareFetchAllCycle(
    signal: AbortSignal,
    options?: { force?: boolean }
  ): Promise<FetchAllCyclePrepared | null> {
    if (signal.aborted) {
      return null
    }
    const providerSignals = this.providerUsageGate.captureAllSignals()
    const force = options?.force === true
    // Why: a disabled provider is neither polled nor read from local tooling; each
    // gate below skips a credential read or substitutes a hidden snapshot.
    const disabled = this.disabledUsageProviderIds()
    const isBlocked = (p: GatedUsageProvider): boolean =>
      disabled.has(p) || providerSignals[p].aborted || !this.isProviderUsageEnabled(p)
    this.resetDisabledProviderCredentialFlags(disabled)
    const claudeDisabledAtStart = isBlocked('claude')
    const [opencodeGen0, miniMaxGen0, zcodeGen0] = [
      this.opencodeFetchGeneration,
      this.minimaxFetchGeneration,
      this.zcodeFetchGeneration
    ]
    // Capture identities before awaits so a switch cannot reattribute the old credentials.
    const claudeTarget = this.claudeFetchTarget
    const claudeGeneration = this.claudeFetchGeneration
    // Why before the awaits: the fork's open Retry-After belongs to the credential this cycle started
    // with, so a key saved mid-cycle must not re-open that wait and re-hit the endpoint (#348).
    const forkPreviousState = {
      deepseek: this.state.deepseek,
      fireworks: this.state.fireworks,
      deepinfra: this.state.deepinfra,
      copilot: this.state.copilot
    }
    // Why in one await with the Claude read: the fork resolvers read credential files, and a
    // separate round trip for them would add a microtask before this cycle's generation stamps.
    const [claudeAuthPreparation, [deepSeek, fireworks, deepInfra, copilot]] = await Promise.all([
      claudeDisabledAtStart ? undefined : this.claudeAuthPreparationResolver?.(claudeTarget),
      Promise.all([
        this.resolveDeepSeekConfig(),
        this.resolveFireworksConfig(),
        this.resolveDeepInfraConfig(),
        this.resolveCopilotConfig()
      ])
    ])
    if (signal.aborted) {
      return null
    }
    if (!claudeDisabledAtStart && !isBlocked('claude')) {
      this.rememberClaudeAuthSnapshot(claudeAuthPreparation, claudeGeneration, claudeTarget)
    }
    const claudeProvenance = claudeAuthPreparation?.provenance ?? 'system'
    const codexTarget = this.codexFetchTarget
    const codexGeneration = this.codexFetchGeneration
    // Gate only Codex, never siblings, when its runtime is skipped (#STA-4422).
    const codexDisabledBeforeProbe = isBlocked('codex')
    const codexHome = codexDisabledBeforeProbe
      ? { skip: true, homePath: null }
      : await this.resolveCodexHome(codexTarget)
    const codexGateAt = !codexDisabledBeforeProbe && codexHome.skip ? Date.now() : null
    if (signal.aborted) {
      return null
    }
    // Evaluate configured-only policies right before each probe so mid-prep changes take effect.
    const shouldSkipProbe = (provider: 'opencode-go' | 'zcode'): boolean =>
      providerSignals[provider].aborted ||
      this.providerUsageGate.isConfiguredOnlyPreSkipped(
        provider,
        this.providerUsageGate.getPolicy(provider, this.usageViewers > 0),
        force
      )
    const opencodeBlockedBeforeProbe = shouldSkipProbe('opencode-go')
    const openCodeGoConfig = opencodeBlockedBeforeProbe
      ? EMPTY_OPENCODE_GO_CONFIG
      : await this.resolveOpenCodeGoConfig()
    if (signal.aborted) {
      return null
    }
    const miniMaxConfigResult = isBlocked('minimax')
      ? EMPTY_MINIMAX_CONFIG_RESULT
      : await this.resolveMiniMaxConfig()
    if (signal.aborted) {
      return null
    }
    const zcodeBlockedBeforeProbe = shouldSkipProbe('zcode')
    const zcodePlanConfigResult = zcodeBlockedBeforeProbe
      ? EMPTY_ZCODE_PLAN_CONFIG_RESULT
      : await this.resolveZcodePlanConfig()
    if (signal.aborted) {
      return null
    }
    if (
      claudeGeneration !== this.claudeFetchGeneration ||
      codexGeneration !== this.codexFetchGeneration ||
      opencodeGen0 !== this.opencodeFetchGeneration ||
      miniMaxGen0 !== this.minimaxFetchGeneration ||
      zcodeGen0 !== this.zcodeFetchGeneration
    ) {
      // Retry through the existing queue with current account homes and credentials.
      this.fullFetchQueued ??= { force: options?.force ?? false }
      return null
    }
    const settleCredentialProbe = (
      provider: 'opencode-go' | 'zcode',
      skipped: boolean,
      hasCredential: boolean
    ): boolean =>
      !skipped &&
      !isBlocked(provider) &&
      this.providerUsageGate.settleConfiguredOnlySkip(
        provider,
        this.usageViewers > 0,
        hasCredential
      )
    const opencodeMissingCredential = settleCredentialProbe(
      'opencode-go',
      opencodeBlockedBeforeProbe,
      hasOpenCodeGoConfiguredCredential(openCodeGoConfig)
    )
    const zcodeMissingCredential = settleCredentialProbe(
      'zcode',
      zcodeBlockedBeforeProbe,
      hasZcodeConfiguredCredential(zcodePlanConfigResult)
    )
    const claudeDisabled = claudeDisabledAtStart || isBlocked('claude')
    const codexDisabled = isBlocked('codex')
    const opencodeSkipped =
      opencodeBlockedBeforeProbe || opencodeMissingCredential || isBlocked('opencode-go')
    const miniMaxDisabled = isBlocked('minimax')
    const grokDisabled = isBlocked('grok')
    const grokAuthReadResult = grokDisabled ? null : readGrokAuthSession()
    const geminiDisabled = isBlocked('gemini')
    // Why gated like Grok's auth read: a switched-off provider must not read its own credential.
    const geminiCliOAuthEnabled = geminiDisabled
      ? false
      : (this.geminiCliOAuthEnabledResolver?.() ?? false)
    const cursorDisabled = isBlocked('cursor')
    const zcodeSkipped = zcodeBlockedBeforeProbe || zcodeMissingCredential || isBlocked('zcode')
    const codexFetchGated = codexDisabled || codexHome.skip
    const codexHomePath = codexHome.homePath
    const codexProvenance = codexFetchGated
      ? null
      : this.getCodexProvenance(codexTarget, codexHomePath)
    // Preserve live usage received while credentials were loading.
    const previousState = this.state
    const codexStateBeforeFetch =
      previousState.codex?.status === 'fetching' ? null : previousState.codex
    const forkProviderCycle = prepareForkProviderCycle({
      disabled,
      signal,
      force,
      previous: forkPreviousState,
      isRetryAfterActive: (limits) => this.isRetryAfterActive(limits),
      configs: { deepSeek, fireworks, deepInfra, copilot },
      syncGenerations: (fingerprints) => ({
        deepSeek: this.syncDeepSeekFetchGeneration(fingerprints.deepSeek),
        fireworks: this.syncFireworksFetchGeneration(fingerprints.fireworks),
        deepInfra: this.syncDeepInfraFetchGeneration(fingerprints.deepInfra),
        copilot: this.syncCopilotFetchGeneration(fingerprints.copilot)
      }),
      apiKeyCredentialError: (provider, message) => this.getApiKeyCredentialError(provider, message)
    })
    // Probe auth during fetch, not hot renderer/mobile getState calls.
    if (grokAuthReadResult) {
      this.grokAuthConfigured = grokAuthReadResult.status === 'ok'
    } else if (disabled.has('grok')) {
      // A switched-off provider must stop reporting a live credential presence.
      this.grokAuthConfigured = false
    }
    const nextOpencodeHash = opencodeSkipped ? null : hashOpenCodeGoConfig(openCodeGoConfig)
    const opencodeConfigChanged =
      nextOpencodeHash !== null && nextOpencodeHash !== this.lastOpencodeConfigHash
    if (opencodeConfigChanged) {
      this.lastOpencodeConfigHash = nextOpencodeHash
      this.opencodeFetchGeneration += 1
    }
    const nextMiniMaxHash = miniMaxDisabled ? null : hashMiniMaxConfig(miniMaxConfigResult)
    const miniMaxConfigChanged =
      nextMiniMaxHash !== null && nextMiniMaxHash !== this.lastMiniMaxConfigHash
    if (miniMaxConfigChanged) {
      this.lastMiniMaxConfigHash = nextMiniMaxHash
      this.minimaxFetchGeneration += 1
    }
    const nextZcodeHash = zcodeSkipped ? null : hashZcodePlanConfig(zcodePlanConfigResult)
    const zcodeConfigChanged = nextZcodeHash !== null && nextZcodeHash !== this.lastZcodeConfigHash
    if (zcodeConfigChanged) {
      this.lastZcodeConfigHash = nextZcodeHash
      this.zcodeFetchGeneration += 1
    }
    const [opencodeGeneration, miniMaxGeneration, zcodeGeneration] = [
      this.opencodeFetchGeneration,
      this.minimaxFetchGeneration,
      this.zcodeFetchGeneration
    ]
    const zcodePlanCredential = resolveZcodePlanCredential(zcodePlanConfigResult)
    this.markProvidersFetching({
      previousState,
      claude: claudeDisabled
        ? previousState.claude
        : this.claudeStateAtCycleStart(previousState.claude),
      codexDisabled,
      codexFetchGated,
      codexStateBeforeFetch,
      opencodeSkipped,
      opencodeMissingCredential,
      opencodeConfigChanged,
      miniMaxDisabled,
      miniMaxConfigChanged,
      grokDisabled,
      geminiDisabled,
      cursorDisabled,
      zcodeSkipped,
      zcodeMissingCredential,
      zcodeConfigChanged,
      changed: {
        deepseek: forkProviderCycle.deepSeek.configChanged,
        fireworks: forkProviderCycle.fireworks.configChanged,
        deepinfra: forkProviderCycle.deepInfra.configChanged,
        copilot: forkProviderCycle.copilot.configChanged
      },
      withFetchingStatus: (limits, provider) => this.withFetchingStatus(limits, provider)
    })
    const missingWslCodexHome =
      codexFetchGated || codexHomePath ? null : this.getMissingWslCodexHomeResult(codexTarget)
    // Live display does not waive automated Retry-After gates.
    const claudeFetchGated =
      claudeDisabled ||
      !this.isClaudeOAuthUsageEnabled() ||
      claudeGeneration !== this.claudeFetchGeneration ||
      (!options?.force && this.shouldSkipAutomatedFetch('claude', previousState.claude))
    // A Retry-After hold can expire during preparation, so pace the read from here.
    if (
      !claudeFetchGated &&
      !options?.force &&
      previousState.claude?.usageMetadata?.retryAtMs !== undefined
    ) {
      this.lastActiveFailureRetryAtByProvider.claude = Date.now()
    }
    const { resultsPromise, ...siblingResultPromises } = startFullCycleProviderFetches({
      force,
      previousState,
      cycleSignal: signal,
      providerSignals,
      claudeFetchSignal: AbortSignal.any([
        signal,
        this.claudeUsageAbortController.signal,
        providerSignals.claude
      ]),
      networkProxySettings: this.networkProxySettingsResolver?.(),
      claudeDisabled,
      claudeFetchGated,
      claudeAuthPreparation,
      allowClaudePtyFallback: this.shouldAllowClaudePtyFallback(claudeAuthPreparation),
      allowClaudeUsagePanelSupplement: this.shouldAllowClaudeUsagePanelSupplement(),
      codexDisabled,
      codexFetchGated,
      codexHomePath,
      codexReadingAccount: codexHome.readingAccount,
      missingWslCodexHome,
      opencodeSkipped,
      openCodeGoApiKey: openCodeGoConfig.apiKey,
      openCodeGoCookie: openCodeGoConfig.sessionCookie,
      openCodeGoWorkspaceIdOverride: openCodeGoConfig.workspaceIdOverride,
      onOpenCodeGoApiKeyResolved: (resolution) => {
        // A credential change invalidates stale in-flight presence results.
        if (
          opencodeGeneration !== this.opencodeFetchGeneration ||
          providerSignals['opencode-go'].aborted
        ) {
          return
        }
        // An undecryptable or briefly unreadable saved key still counts, so the bar stays up.
        this.openCodeGoApiKeyConfigured =
          resolution.status === 'found' ||
          openCodeGoConfig.apiKeyError !== null ||
          openCodeGoConfig.apiKeyReadSkipped
      },
      fetchKimi: () =>
        disabled.has('kimi')
          ? Promise.resolve(this.disabledUsageProviderSnapshot('kimi'))
          : this.fetchKimiWithResolvedHome(),
      miniMaxDisabled,
      miniMaxConfigResult,
      grokDisabled,
      grokAuthReadResult,
      geminiDisabled,
      geminiCliOAuthEnabled,
      cursorDisabled,
      onCursorAuthConfigured: (configured) => {
        this.cursorAuthConfigured = configured
      },
      zcodeSkipped,
      zcodePlanConfigResult,
      zcodePlanCredential
    })
    const [claudeResult, codexResult, opencodeGoResult, kimiResult, miniMaxResult] =
      await resultsPromise
    if (signal.aborted) {
      return null
    }
    applyOpenCodeGoApiKeyErrorFallback(
      opencodeGoResult,
      opencodeSkipped,
      openCodeGoConfig.apiKeyError
    )
    return {
      claudeTarget,
      claudeGeneration,
      claudeAuthPreparation,
      claudeProvenance,
      codexTarget,
      previousState,
      codexFetchGated,
      codexGateAt,
      codexStateBeforeFetch,
      codexProvenance,
      codexHomePath,
      codexGeneration,
      opencodeConfigChanged,
      opencodeGeneration,
      opencodeSkipped,
      miniMaxConfigChanged,
      miniMaxGeneration,
      miniMaxDisabled,
      grokDisabled,
      geminiDisabled,
      cursorDisabled,
      zcodeConfigChanged,
      zcodeGeneration,
      forkProviderCycle,
      zcodeSkipped,
      claudeFetchGated,
      providerSignals,
      results: [claudeResult, codexResult, opencodeGoResult, kimiResult, miniMaxResult],
      ...siblingResultPromises
    }
  }
}

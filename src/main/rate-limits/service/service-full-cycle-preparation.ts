/* eslint-disable max-lines -- Why: upstream-owned and at its budget (286/300); the fork's +20-line delta rides inside it, and splitting costs a permanent sync hunk. */
import { prepareForkProviderCycle } from '../fork/fork-provider-cycle'
import { RateLimitServiceCycleFetchState } from './service-cycle-fetch-state'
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
    const codexHome = isBlocked('codex')
      ? { skip: true, homePath: null }
      : await this.resolveCodexHome(codexTarget)
    // Evaluate configured-only policies right before each probe so mid-prep changes take effect.
    const opencodeCycle = this.providerUsageGate.resolveCycleConfiguredOnly(
      'opencode-go',
      this.usageViewers > 0,
      force
    )
    const opencodeBlockedBeforeProbe = opencodeCycle.preSkipped || isBlocked('opencode-go')
    const openCodeGoConfig = opencodeBlockedBeforeProbe
      ? EMPTY_OPENCODE_GO_CONFIG
      : await this.resolveOpenCodeGoConfig()
    const opencodeSkippedAtPrep = opencodeBlockedBeforeProbe
      ? true
      : this.providerUsageGate.settleConfiguredOnlySkip(
          'opencode-go',
          opencodeCycle,
          hasOpenCodeGoConfiguredCredential(openCodeGoConfig)
        )
    const miniMaxConfigResult = isBlocked('minimax')
      ? EMPTY_MINIMAX_CONFIG_RESULT
      : await this.resolveMiniMaxConfig()
    const zcodeCycle = this.providerUsageGate.resolveCycleConfiguredOnly(
      'zcode',
      this.usageViewers > 0,
      force
    )
    const zcodeBlockedBeforeProbe = zcodeCycle.preSkipped || isBlocked('zcode')
    const zcodePlanConfigResult = zcodeBlockedBeforeProbe
      ? EMPTY_ZCODE_PLAN_CONFIG_RESULT
      : await this.resolveZcodePlanConfig()
    const zcodeSkippedAtPrep = zcodeBlockedBeforeProbe
      ? true
      : this.providerUsageGate.settleConfiguredOnlySkip(
          'zcode',
          zcodeCycle,
          hasZcodeConfiguredCredential(zcodePlanConfigResult)
        )
    const grokAuthReadResult = isBlocked('grok')
      ? null
      : (await import('../providers/grok/grok-auth')).readGrokAuthSession()
    if (signal.aborted) {
      return null
    }
    const claudeDisabled = claudeDisabledAtStart || isBlocked('claude')
    const codexDisabled = isBlocked('codex')
    const opencodeSkipped = opencodeSkippedAtPrep || isBlocked('opencode-go')
    const miniMaxDisabled = isBlocked('minimax')
    const grokDisabled = isBlocked('grok')
    const cursorDisabled = isBlocked('cursor')
    const zcodeSkipped = zcodeSkippedAtPrep || isBlocked('zcode')
    const codexFetchGated = codexDisabled || codexHome.skip
    const codexHomePath = codexHome.homePath
    const codexProvenance = codexFetchGated
      ? null
      : this.getCodexProvenance(codexTarget, codexHomePath)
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
      claude: this.claudeStateAtCycleStart(previousState.claude),
      codexDisabled,
      codexFetchGated,
      codexStateBeforeFetch,
      opencodeSkipped,
      opencodeConfigChanged,
      miniMaxDisabled,
      miniMaxConfigChanged,
      grokDisabled,
      cursorDisabled,
      zcodeSkipped,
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
    const { resultsPromise, grokResultPromise, cursorResultPromise, zcodeResultPromise } =
      startFullCycleProviderFetches({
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
        // Why a call-site gate: Kimi's home resolver probes for the CLI, and a switched-off
        // provider must not be read from installed tooling at all.
        fetchKimi: () =>
          disabled.has('kimi')
            ? Promise.resolve(this.disabledUsageProviderSnapshot('kimi'))
            : this.fetchKimiWithResolvedHome(),
        miniMaxDisabled,
        miniMaxConfigResult,
        grokDisabled,
        grokAuthReadResult,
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
      codexDisabled,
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
      cursorDisabled,
      zcodeConfigChanged,
      zcodeGeneration,
      forkProviderCycle,
      zcodeSkipped,
      claudeFetchGated,
      providerSignals,
      results: [claudeResult, codexResult, opencodeGoResult, kimiResult, miniMaxResult],
      grokResultPromise,
      cursorResultPromise,
      zcodeResultPromise
    }
  }
}

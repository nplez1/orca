import { RateLimitServiceFullCyclePreparation } from './service-full-cycle-preparation'
import { providerResultSnapshot } from './service-provider-result-snapshot'
import { applyForkProviderCycle, settleForkProviderCycleSlots } from '../fork/fork-provider-cycle'
import { isZcodeUsageCredentialCurrent } from '../providers/zcode/zcode-usage-credentials'
import { settleSiblingProviderResult } from './service-sibling-provider-result'
import { hasKnownProvenanceChange } from './service-result-policy'
import { resolveMuseCycleState, startMuseUsageFetch } from './service-muse-usage-fetch'
import type { GatedUsageProvider } from './service-types'

export abstract class RateLimitServiceFullCycleApplication extends RateLimitServiceFullCyclePreparation {
  protected async runFetchAllCycle(
    signal: AbortSignal,
    options?: { force?: boolean }
  ): Promise<void> {
    const museBeforeFetch = this.state.muse
    const museEnabled = this.isMuseUsageEnabled()
    const museProviderSignal = this.providerUsageAbortSignal('muse')
    const museCycle = new AbortController()
    const museResultPromise = startMuseUsageFetch({
      signal: AbortSignal.any([signal, museProviderSignal, museCycle.signal]),
      enabled: museEnabled,
      previous: museBeforeFetch,
      hasDisabledMuseOverride: this.providerUsageGate.hasDisabledMuseOverride(),
      withFetchingStatus: (prev) => this.withFetchingStatus(prev, 'muse'),
      onBeforeFetch: (muse) => this.updateState({ ...this.state, muse })
    })
    let prepared
    try {
      prepared = await this.prepareFetchAllCycle(signal, options)
    } finally {
      if (!prepared) {
        museCycle.abort()
        await museResultPromise
      }
    }
    if (!prepared) {
      return
    }
    const {
      claudeTarget,
      claudeGeneration,
      claudeProvenance,
      codexTarget,
      previousState,
      codexFetchGated,
      codexGateAt,
      codexStateBeforeFetch,
      codexProvenance,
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
      zcodeSkipped,
      forkProviderCycle,
      claudeFetchGated,
      providerSignals,
      results: [claudeResult, codexResult, opencodeGoResult, kimiResult, miniMaxResult],
      grokResultPromise,
      geminiResultPromise,
      cursorResultPromise,
      zcodeResultPromise
    } = prepared
    // Why read here: the settings switch is not in the prepared snapshot, and a switched-off
    // Codex must not publish a reading.
    const codexDisabled = this.isUsageProviderDisabled('codex')
    if (signal.aborted) {
      return
    }

    const claude = providerResultSnapshot('claude', claudeResult)

    const codex = providerResultSnapshot('codex', codexResult)

    // Why the fallback: OpenCode Go reports its monthly window slot explicitly even when empty.
    const opencodeGo = providerResultSnapshot('opencode-go', opencodeGoResult, { monthly: null })

    const kimi = providerResultSnapshot('kimi', kimiResult)

    const miniMax = providerResultSnapshot('minimax', miniMaxResult)

    const isCurrent = (provider: GatedUsageProvider): boolean =>
      !providerSignals[provider].aborted && this.isProviderUsageEnabled(provider)
    const latestCodexHome =
      !codexFetchGated && isCurrent('codex') && codexGeneration === this.codexFetchGeneration
        ? await this.resolveCodexHome(codexTarget)
        : null
    const gateAt = latestCodexHome?.skip ? Date.now() : codexGateAt
    if (signal.aborted) {
      return
    }
    const latestClaudeAuthPreparation =
      !claudeFetchGated && isCurrent('claude') && claudeGeneration === this.claudeFetchGeneration
        ? await this.claudeAuthPreparationResolver?.(claudeTarget)
        : undefined
    if (signal.aborted) {
      return
    }
    const latestClaudeProvenance = latestClaudeAuthPreparation?.provenance ?? 'system'
    // Skips have no provenance and must not reattribute in-flight usage to System Default (#STA-4422).
    const shouldApplyCodex =
      !codexDisabled &&
      latestCodexHome !== null &&
      isCurrent('codex') &&
      !latestCodexHome.skip &&
      codexGeneration === this.codexFetchGeneration &&
      codexProvenance === this.getCodexProvenance(codexTarget, latestCodexHome.homePath)
    const codexBecameUnavailable =
      !codexDisabled &&
      latestCodexHome?.skip &&
      isCurrent('codex') &&
      codexGeneration === this.codexFetchGeneration
    // Gated Claude made no attempt; passthrough must not advance failure or stale-policy clocks.
    const shouldApplyClaude =
      !claudeFetchGated &&
      isCurrent('claude') &&
      claudeGeneration === this.claudeFetchGeneration &&
      claudeProvenance === latestClaudeProvenance &&
      this.isSameClaudeTarget(claudeTarget, this.claudeFetchTarget)
    const shouldApplyOpencode =
      !opencodeSkipped &&
      isCurrent('opencode-go') &&
      opencodeGeneration === this.opencodeFetchGeneration
    const shouldApplyMiniMax =
      !miniMaxDisabled && isCurrent('minimax') && miniMaxGeneration === this.minimaxFetchGeneration

    if (shouldApplyClaude) {
      this.trackActiveFailureStreak('claude', claude)
      const home = prepared.claudeAuthPreparation?.configDir
      this.rememberUsageReadingAccount('claude', claudeTarget, home, claudeProvenance)
    }
    if (shouldApplyCodex) {
      this.trackActiveFailureStreak('codex', codex)
      const home = prepared.codexHomePath
      this.rememberUsageReadingAccount('codex', codexTarget, home, codexProvenance)
    }
    if (shouldApplyOpencode) {
      this.trackActiveFailureStreak('opencode-go', opencodeGo)
    }
    this.trackActiveFailureStreak('kimi', kimi)
    if (shouldApplyMiniMax) {
      this.trackActiveFailureStreak('minimax', miniMax)
    }

    // Both generation and provenance must match before an in-flight Codex result can publish.
    this.updateState({
      ...this.state,
      claude: shouldApplyClaude
        ? this.resolveClaudeFetchApply(claude, previousState.claude)
        : this.state.claude,
      codex: shouldApplyCodex
        ? this.applyStalePolicy(codex, previousState.codex)
        : codexBecameUnavailable
          ? codexStateBeforeFetch
          : this.state.codex,
      opencodeGo: shouldApplyOpencode
        ? opencodeConfigChanged
          ? opencodeGo
          : this.applyStalePolicy(opencodeGo, previousState.opencodeGo)
        : this.state.opencodeGo,
      kimi: this.applyStalePolicy(kimi, previousState.kimi),
      minimax: shouldApplyMiniMax
        ? miniMaxConfigChanged
          ? miniMax
          : this.applyStalePolicy(miniMax, previousState.minimax)
        : this.state.minimax
    })

    // A gated Codex reading still binds the automated gate for MIN_REFETCH_MS.
    this.lastCodexFullGate =
      !codexDisabled &&
      gateAt !== null &&
      isCurrent('codex') &&
      codexGeneration === this.codexFetchGeneration
        ? {
            at: gateAt,
            generation: codexGeneration,
            target: codexTarget,
            reading: this.state.codex
          }
        : null
    const [grokSettled, geminiSettled, cursorSettled, zcodeSettled] = await Promise.all([
      grokResultPromise,
      geminiResultPromise,
      cursorResultPromise,
      zcodeResultPromise
    ])
    const { deepseek, fireworks, deepinfra, copilot } =
      await applyForkProviderCycle(forkProviderCycle)
    if (signal.aborted) {
      return
    }
    const shouldApplyGrok = !grokDisabled && isCurrent('grok')
    const shouldApplyGemini = !geminiDisabled && isCurrent('gemini')
    const shouldApplyCursor = !cursorDisabled && isCurrent('cursor')
    const shouldApplyZcode =
      !zcodeSkipped && isCurrent('zcode') && zcodeGeneration === this.zcodeFetchGeneration
    const grok = settleSiblingProviderResult('grok', grokSettled)
    const gemini = settleSiblingProviderResult('gemini', geminiSettled)
    const cursor = settleSiblingProviderResult('cursor', cursorSettled)
    const settledZcode = settleSiblingProviderResult('zcode', zcodeSettled)
    const zcode =
      shouldApplyZcode && !isZcodeUsageCredentialCurrent(settledZcode)
        ? {
            ...settledZcode,
            status: 'unavailable' as const,
            session: null,
            weekly: null,
            monthly: null,
            error: 'ZCode Coding Plan account changed during refresh'
          }
        : settledZcode
    // Discard Cursor stale usage only for a known account change; unidentified transient failures retain their last reading.
    const cursorAccountChanged = hasKnownProvenanceChange(previousState.cursor, cursor)
    const previousZcodeAccount = previousState.zcode?.usageMetadata?.authProvenance
    const zcodeAccount = zcode.usageMetadata?.authProvenance
    const sameZcodeAccount =
      previousZcodeAccount !== undefined &&
      zcodeAccount !== undefined &&
      previousZcodeAccount === zcodeAccount
    const {
      deepseek: deepSeekSlot,
      fireworks: fireworksSlot,
      deepinfra: deepInfraSlot,
      copilot: copilotSlot
    } = settleForkProviderCycleSlots({
      prepared: forkProviderCycle,
      settled: { deepseek, fireworks, deepinfra, copilot },
      generations: this.forkProviderFetchGenerations(),
      previousState,
      currentState: this.state,
      onReading: (provider, limits) => this.trackActiveFailureStreak(provider, limits),
      applyStalePolicy: (fresh, previous) => this.applyStalePolicy(fresh, previous)
    })
    if (shouldApplyGrok) {
      this.trackActiveFailureStreak('grok', grok)
    }
    if (shouldApplyGemini) {
      this.trackActiveFailureStreak('gemini', gemini)
    }
    if (shouldApplyCursor) {
      this.trackActiveFailureStreak('cursor', cursor)
    }
    if (shouldApplyZcode) {
      this.trackActiveFailureStreak('zcode', zcode)
    }
    this.updateState({
      ...this.state,
      grok: shouldApplyGrok ? this.applyStalePolicy(grok, previousState.grok) : this.state.grok,
      gemini: shouldApplyGemini
        ? this.applyStalePolicy(gemini, previousState.gemini)
        : this.state.gemini,
      cursor: shouldApplyCursor
        ? cursorAccountChanged
          ? cursor
          : this.applyStalePolicy(cursor, previousState.cursor)
        : this.state.cursor,
      zcode: !shouldApplyZcode
        ? this.state.zcode
        : zcodeConfigChanged
          ? zcode
          : zcode.status === 'error' && !sameZcodeAccount
            ? zcode
            : this.applyStalePolicy(zcode, previousState.zcode),
      deepseek: deepSeekSlot,
      fireworks: fireworksSlot,
      deepinfra: deepInfraSlot,
      copilot: copilotSlot
    })

    // Published separately so slow CLI probes never delay the sibling batch above.
    const museSettled = await museResultPromise
    if (signal.aborted) {
      return
    }
    const muse = resolveMuseCycleState({
      museEnabledAtStart: museEnabled,
      museEnabledNow: this.isMuseUsageEnabled(),
      aborted: museProviderSignal.aborted,
      settled: museSettled,
      beforeFetch: museBeforeFetch,
      current: this.state.muse,
      hasDisabledMuseOverride: this.providerUsageGate.hasDisabledMuseOverride(),
      applyStalePolicy: (fresh, prev) => this.applyStalePolicy(fresh, prev),
      onSettled: (reading) => this.trackActiveFailureStreak('muse', reading)
    })
    this.updateState({ ...this.state, muse })
  }
}

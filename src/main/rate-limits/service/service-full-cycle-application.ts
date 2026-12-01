import { RateLimitServiceFullCyclePreparation } from './service-full-cycle-preparation'
import { providerResultSnapshot } from './service-provider-result-snapshot'
import { applyForkProviderCycle } from '../fork/fork-provider-cycle'
import { isZcodeUsageCredentialCurrent } from '../providers/zcode/zcode-usage-credentials'
import { settleSiblingProviderResult } from './service-sibling-provider-result'
import { providerDisabledUsageSnapshot } from './disabled-usage-snapshot'
import { hasKnownProvenanceChange } from './service-result-policy'
import { resolveMuseCycleState, startMuseUsageFetch } from './service-muse-usage-fetch'
import type { ProviderRateLimits } from '../../../shared/agent-usage/rate-limits/rate-limit-types'

export abstract class RateLimitServiceFullCycleApplication extends RateLimitServiceFullCyclePreparation {
  protected async runFetchAllCycle(
    signal: AbortSignal,
    options?: { force?: boolean }
  ): Promise<void> {
    const museBeforeFetch = this.state.muse
    const museEnabled = this.isProviderUsageEnabled('muse')
    const museProviderSignal = this.providerUsageAbortSignal('muse')
    const museResultPromise = startMuseUsageFetch({
      signal: this.providerUsageFetchSignal('muse', signal),
      enabled: museEnabled,
      previous: museBeforeFetch,
      hasDisabledMuseOverride: this.providerUsageGate.hasDisabledMuseOverride(),
      withFetchingStatus: (prev) => this.withFetchingStatus(prev, 'muse'),
      onBeforeFetch: (muse) => this.updateState({ ...this.state, muse })
    })
    const prepared = await this.prepareFetchAllCycle(signal, options)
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
      codexDisabled,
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
      cursorDisabled,
      zcodeConfigChanged,
      zcodeGeneration,
      forkProviderCycle,
      claudeFetchGated,
      providerSignals,
      results: [claudeResult, codexResult, opencodeGoResult, kimiResult, miniMaxResult],
      grokResultPromise,
      cursorResultPromise,
      zcodeResultPromise
    } = prepared
    if (signal.aborted) {
      return
    }

    const claude = providerResultSnapshot('claude', claudeResult)

    const codex = providerResultSnapshot('codex', codexResult)

    // Why the fallback: OpenCode Go reports its monthly window slot explicitly even when empty.
    const opencodeGo = providerResultSnapshot('opencode-go', opencodeGoResult, { monthly: null })

    const kimi = providerResultSnapshot('kimi', kimiResult)

    const miniMax = providerResultSnapshot('minimax', miniMaxResult)

    // Why: a disabled provider skips these late reads too — resolveCodexHome and the
    // Claude auth preparation both touch local credential homes after the fetch.
    const codexDisabled = this.isUsageProviderDisabled('codex')
    const claudeDisabled = this.isUsageProviderDisabled('claude')
    const latestCodexHome = codexDisabled
      ? { skip: true, homePath: null }
      : await this.resolveCodexHome(codexTarget)
    const latestClaudeAuthPreparation = claudeDisabled
      ? undefined
      : await this.claudeAuthPreparationResolver?.(claudeTarget)
    if (signal.aborted) {
      return
    }
    const latestClaudeProvenance = latestClaudeAuthPreparation?.provenance ?? 'system'
    const claudeEnabledNow = this.isProviderUsageEnabled('claude')
    const codexEnabledNow = this.isProviderUsageEnabled('codex')
    const opencodeEnabledNow = this.isProviderUsageEnabled('opencode-go')
    const miniMaxEnabledNow = this.isProviderUsageEnabled('minimax')
    // Skips have no provenance and must not reattribute in-flight usage to System Default (#STA-4422).
    const shouldApplyCodex =
      !codexDisabled &&
      !codexFetchGated &&
      codexEnabledNow &&
      !providerSignals.codex.aborted &&
      !latestCodexHome.skip &&
      codexGeneration === this.codexFetchGeneration &&
      codexProvenance === this.getCodexProvenance(codexTarget, latestCodexHome.homePath)
    const codexBecameUnavailable =
      !codexDisabled &&
      !codexFetchGated &&
      latestCodexHome.skip &&
      codexGeneration === this.codexFetchGeneration
    // Gated Claude made no attempt; passthrough must not advance failure or stale-policy clocks.
    const shouldApplyClaude =
      !claudeDisabled &&
      !claudeFetchGated &&
      claudeEnabledNow &&
      !providerSignals.claude.aborted &&
      claudeGeneration === this.claudeFetchGeneration &&
      claudeProvenance === latestClaudeProvenance &&
      this.isSameClaudeTarget(claudeTarget, this.claudeFetchTarget)
    const shouldApplyOpencode =
      !opencodeSkipped &&
      opencodeEnabledNow &&
      !providerSignals['opencode-go'].aborted &&
      opencodeGeneration === this.opencodeFetchGeneration
    const shouldApplyMiniMax =
      !miniMaxDisabled &&
      miniMaxEnabledNow &&
      !providerSignals.minimax.aborted &&
      miniMaxGeneration === this.minimaxFetchGeneration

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
      claude: !claudeEnabledNow
        ? this.state.claude?.updatedAt
          ? this.state.claude
          : providerDisabledUsageSnapshot('claude')
        : shouldApplyClaude
          ? this.resolveClaudeFetchApply(claude, previousState.claude)
          : this.state.claude,
      codex: !codexEnabledNow
        ? this.state.codex?.updatedAt
          ? this.state.codex
          : providerDisabledUsageSnapshot('codex')
        : shouldApplyCodex
          ? this.applyStalePolicy(codex, previousState.codex)
          : codexBecameUnavailable
            ? codexStateBeforeFetch
            : this.state.codex,
      opencodeGo:
        !opencodeEnabledNow || this.providerUsageGate.isConfiguredOnlySkipped('opencode-go')
          ? providerDisabledUsageSnapshot('opencode-go')
          : shouldApplyOpencode
            ? opencodeConfigChanged
              ? opencodeGo
              : this.applyStalePolicy(opencodeGo, previousState.opencodeGo)
            : this.state.opencodeGo,
      kimi: this.applyStalePolicy(kimi, previousState.kimi),
      minimax: !miniMaxEnabledNow
        ? providerDisabledUsageSnapshot('minimax')
        : shouldApplyMiniMax
          ? miniMaxConfigChanged
            ? miniMax
            : this.applyStalePolicy(miniMax, previousState.minimax)
          : this.state.minimax
    })

    // Bind the gate to the Codex reading this cycle published before other providers settle.
    const codexReading = this.state.codex
    const [grokSettled, cursorSettled, zcodeSettled] = await Promise.all([
      grokResultPromise,
      cursorResultPromise,
      zcodeResultPromise
    ])
    const { deepseek, fireworks, deepinfra, copilot } =
      await applyForkProviderCycle(forkProviderCycle)
    if (signal.aborted) {
      return
    }
    const grokEnabledNow = this.isProviderUsageEnabled('grok')
    const cursorEnabledNow = this.isProviderUsageEnabled('cursor')
    const zcodeEnabledNow = this.isProviderUsageEnabled('zcode')
    const shouldApplyGrok = !grokDisabled && grokEnabledNow && !providerSignals.grok.aborted
    const shouldApplyCursor = !cursorDisabled && cursorEnabledNow && !providerSignals.cursor.aborted
    const grok = settleSiblingProviderResult('grok', grokSettled)
    const cursor = settleSiblingProviderResult('cursor', cursorSettled)
    const settledZcode = settleSiblingProviderResult('zcode', zcodeSettled)
    const zcode =
      !zcodeSkipped && !isZcodeUsageCredentialCurrent(settledZcode)
        ? {
            ...settledZcode,
            status: 'unavailable' as const,
            session: null,
            weekly: null,
            monthly: null,
            error: 'ZCode Coding Plan account changed during refresh'
          }
        : settledZcode
    const shouldApplyZcode =
      !zcodeSkipped &&
      zcodeEnabledNow &&
      !providerSignals.zcode.aborted &&
      zcodeGeneration === this.zcodeFetchGeneration
    // Discard Cursor stale usage only for a known account change; unidentified transient failures retain their last reading.
    const cursorAccountChanged = hasKnownProvenanceChange(previousState.cursor, cursor)
    const previousZcodeAccount = previousState.zcode?.usageMetadata?.authProvenance
    const zcodeAccount = zcode.usageMetadata?.authProvenance
    const sameZcodeAccount =
      previousZcodeAccount !== undefined &&
      zcodeAccount !== undefined &&
      previousZcodeAccount === zcodeAccount
    // Why: a credential paste between cycles must discard the in-flight result, or the old key's snapshot overwrites the new one.
    const shouldApplyDeepSeek =
      forkProviderCycle.deepSeek.generation === this.deepseekFetchGeneration
    const shouldApplyFireworks =
      forkProviderCycle.fireworks.generation === this.fireworksFetchGeneration
    const shouldApplyDeepInfra =
      forkProviderCycle.deepInfra.generation === this.deepinfraFetchGeneration
    const shouldApplyCopilot = forkProviderCycle.copilot.generation === this.copilotFetchGeneration
    this.trackActiveFailureStreak('grok', grok)
    this.trackActiveFailureStreak('cursor', cursor)
    if (shouldApplyZcode) {
      this.trackActiveFailureStreak('zcode', zcode)
    }
    // Why not gated: no request was made, so the failure streak must not grow on the old snapshot.
    if (shouldApplyDeepSeek && !forkProviderCycle.deepSeek.fetchGated) {
      this.trackActiveFailureStreak('deepseek', deepseek)
    }
    if (shouldApplyFireworks && !forkProviderCycle.fireworks.fetchGated) {
      this.trackActiveFailureStreak('fireworks', fireworks)
    }
    if (shouldApplyDeepInfra && !forkProviderCycle.deepInfra.fetchGated) {
      this.trackActiveFailureStreak('deepinfra', deepinfra)
    }
    if (shouldApplyCopilot && !forkProviderCycle.copilot.fetchGated) {
      this.trackActiveFailureStreak('copilot', copilot)
    }
    this.updateState({
      ...this.state,
      grok: this.applyStalePolicy(grok, previousState.grok),
      cursor: cursorAccountChanged ? cursor : this.applyStalePolicy(cursor, previousState.cursor),
      zcode: !shouldApplyZcode
        ? this.state.zcode
        : zcodeConfigChanged
          ? zcode
          : zcode.status === 'error' && !sameZcodeAccount
            ? zcode
            : this.applyStalePolicy(zcode, previousState.zcode),
      deepseek: this.applyForkProviderResult({
        gated: forkProviderCycle.deepSeek.fetchGated,
        applies: shouldApplyDeepSeek,
        configChanged: forkProviderCycle.deepSeek.configChanged,
        fresh: deepseek,
        previous: previousState.deepseek,
        current: this.state.deepseek
      }),
      fireworks: this.applyForkProviderResult({
        gated: forkProviderCycle.fireworks.fetchGated,
        applies: shouldApplyFireworks,
        configChanged: forkProviderCycle.fireworks.configChanged,
        fresh: fireworks,
        previous: previousState.fireworks,
        current: this.state.fireworks
      }),
      deepinfra: this.applyForkProviderResult({
        gated: forkProviderCycle.deepInfra.fetchGated,
        applies: shouldApplyDeepInfra,
        configChanged: forkProviderCycle.deepInfra.configChanged,
        fresh: deepinfra,
        previous: previousState.deepinfra,
        current: this.state.deepinfra
      }),
      copilot: this.applyForkProviderResult({
        gated: forkProviderCycle.copilot.fetchGated,
        applies: shouldApplyCopilot,
        configChanged: forkProviderCycle.copilot.configChanged,
        fresh: copilot,
        previous: previousState.copilot,
        current: this.state.copilot
      })
    })

    // Published separately so slow CLI probes never delay the sibling batch above.
    const museSettled = await museResultPromise
    if (signal.aborted) {
      return
    }
    const muse = resolveMuseCycleState({
      museEnabledAtStart: museEnabled,
      museEnabledNow: this.isProviderUsageEnabled('muse'),
      aborted: museProviderSignal.aborted,
      settled: museSettled,
      beforeFetch: museBeforeFetch,
      current: this.state.muse,
      hasDisabledMuseOverride: this.providerUsageGate.hasDisabledMuseOverride(),
      applyStalePolicy: (fresh, prev) => this.applyStalePolicy(fresh, prev),
      onSettled: (reading) => this.trackActiveFailureStreak('muse', reading)
    })
  }

  /** A gated provider made no request, so it keeps the state it already has; otherwise the
   *  reading is applied as a fresh credential's or through the shared stale policy. */
  private applyForkProviderResult(args: {
    gated: boolean
    applies: boolean
    configChanged: boolean
    fresh: ProviderRateLimits
    previous: ProviderRateLimits | null
    current: ProviderRateLimits | null
  }): ProviderRateLimits | null {
    // Why `current` and not `previous`: a credential saved mid-cycle must not be overwritten
    // by the old key's snapshot, and a gated cycle leaves `current` equal to `previous`.
    if (args.gated || !args.applies) {
      return args.current
    }
    return args.configChanged ? args.fresh : this.applyStalePolicy(args.fresh, args.previous)
  }

  // Started before the shared preparation awaits; a hidden meter or a switched-off provider skips the spawn.
  private startMuseUsageFetch(signal: AbortSignal): Promise<SettledProviderResult> {
    const enabled =
      !this.isUsageProviderDisabled('muse') && (this.museUsageEnabledResolver?.() ?? true)
    const previous = this.state.muse
    const beforeFetch = enabled
      ? this.withFetchingStatus(previous, 'muse')
      : (previous ?? disabledUsageSnapshot('muse'))
    this.updateState({ ...this.state, muse: beforeFetch })
    return prepareMuseUsageFetch(signal, enabled, beforeFetch)
  }
}

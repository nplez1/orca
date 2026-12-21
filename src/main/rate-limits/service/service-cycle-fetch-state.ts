import type {
  ForkUsageProviderId,
  ForkUsageStateKey
} from '../../../shared/usage-providers/usage-provider-manifest'
import { buildFullCycleStartState } from './full-cycle-start-state'
import { RateLimitServiceAntigravityAccounts } from './service-antigravity-accounts'
import type {
  ActiveRateLimitProvider,
  InternalRateLimitState,
  ProviderRateLimits
} from './service-types'

/** The two pieces of fetch-cycle bookkeeping a full cycle needs but that carry no
 *  provider logic of their own: which in-flight fetch each generation stamp
 *  belongs to, and the state a cycle publishes while every provider is fetching. */
export abstract class RateLimitServiceCycleFetchState extends RateLimitServiceAntigravityAccounts {
  /** Bump a provider's fetch generation when its credential fingerprint moved, and
   *  answer the generation an in-flight fetch is stamped with. A stale response
   *  whose stamp no longer matches is discarded by the apply phase. */
  protected syncOpencodeFetchGeneration(fingerprint: string): number {
    if (fingerprint !== this.lastOpencodeConfigHash) {
      this.lastOpencodeConfigHash = fingerprint
      this.opencodeFetchGeneration += 1
    }
    return this.opencodeFetchGeneration
  }

  protected syncMiniMaxFetchGeneration(fingerprint: string): number {
    if (fingerprint !== this.lastMiniMaxConfigHash) {
      this.lastMiniMaxConfigHash = fingerprint
      this.minimaxFetchGeneration += 1
    }
    return this.minimaxFetchGeneration
  }

  protected syncZcodeFetchGeneration(fingerprint: string): number {
    if (fingerprint !== this.lastZcodeConfigHash) {
      this.lastZcodeConfigHash = fingerprint
      this.zcodeFetchGeneration += 1
    }
    return this.zcodeFetchGeneration
  }

  protected syncDeepSeekFetchGeneration(fingerprint: string): {
    generation: number
    changed: boolean
  } {
    const changed = fingerprint !== this.lastDeepSeekConfigHash
    if (changed) {
      this.lastDeepSeekConfigHash = fingerprint
      this.deepseekFetchGeneration += 1
    }
    return { generation: this.deepseekFetchGeneration, changed }
  }

  protected syncFireworksFetchGeneration(fingerprint: string): {
    generation: number
    changed: boolean
  } {
    const changed = fingerprint !== this.lastFireworksConfigHash
    if (changed) {
      this.lastFireworksConfigHash = fingerprint
      this.fireworksFetchGeneration += 1
    }
    return { generation: this.fireworksFetchGeneration, changed }
  }

  protected syncDeepInfraFetchGeneration(fingerprint: string): {
    generation: number
    changed: boolean
  } {
    const changed = fingerprint !== this.lastDeepInfraConfigHash
    if (changed) {
      this.lastDeepInfraConfigHash = fingerprint
      this.deepinfraFetchGeneration += 1
    }
    return { generation: this.deepinfraFetchGeneration, changed }
  }

  protected syncCopilotFetchGeneration(fingerprint: string): {
    generation: number
    changed: boolean
  } {
    const changed = fingerprint !== this.lastCopilotConfigHash
    if (changed) {
      this.lastCopilotConfigHash = fingerprint
      this.copilotFetchGeneration += 1
    }
    return { generation: this.copilotFetchGeneration, changed }
  }

  /** The settings switch and the meter's own policy both gate the Muse CLI spawn. */
  protected isMuseUsageEnabled(): boolean {
    return !this.isUsageProviderDisabled('muse') && this.isProviderUsageEnabled('muse')
  }

  /** The generation stamps the apply phase compares a settled fork reading against. */
  protected forkProviderFetchGenerations(): Record<ForkUsageProviderId, number> {
    return {
      deepseek: this.deepseekFetchGeneration,
      fireworks: this.fireworksFetchGeneration,
      deepinfra: this.deepinfraFetchGeneration,
      copilot: this.copilotFetchGeneration
    }
  }

  /** Mark every provider as fetching while its previous data stays visible, so the
   *  meters do not blink empty for the length of a cycle.
   *
   *  A provider whose credential fingerprint moved loses its snapshot — that reading
   *  belonged to the old credential. Codex is the exception either way: a gated
   *  Codex makes no attempt, so a "fetching" chip would never settle. */
  protected markProvidersFetching(args: {
    previousState: InternalRateLimitState
    /** Null on a disabled Claude slot before its first reading, which the builder accepts. */
    claude: ProviderRateLimits | null
    codexDisabled: boolean
    codexFetchGated: boolean
    codexStateBeforeFetch: ProviderRateLimits | null
    opencodeSkipped: boolean
    opencodeMissingCredential: boolean
    opencodeConfigChanged: boolean
    kimiDisabled: boolean
    miniMaxDisabled: boolean
    miniMaxConfigChanged: boolean
    grokDisabled: boolean
    geminiDisabled: boolean
    cursorDisabled: boolean
    zcodeSkipped: boolean
    zcodeMissingCredential: boolean
    zcodeConfigChanged: boolean
    mistralVibeSkipped: boolean
    changed: Record<ForkUsageStateKey, boolean>
    withFetchingStatus: (
      limits: ProviderRateLimits | null,
      provider: ActiveRateLimitProvider
    ) => ProviderRateLimits
  }): void {
    const { previousState, changed, withFetchingStatus } = args
    // Upstream's builder owns the slots the usage-policy gate covers; the fork's own four are
    // gated by the settings switch instead, so their start slots come from the fork cycle.
    const forkSlot = (provider: ForkUsageStateKey, reset: boolean): ProviderRateLimits =>
      withFetchingStatus(reset ? null : previousState[provider], provider)
    this.updateState({
      ...buildFullCycleStartState({
        previousState,
        claude: args.claude,
        codexDisabled: args.codexDisabled,
        codexFetchGated: args.codexFetchGated,
        codexStateBeforeFetch: args.codexStateBeforeFetch,
        opencodeSkipped: args.opencodeSkipped,
        opencodeMissingCredential: args.opencodeMissingCredential,
        opencodeConfigChanged: args.opencodeConfigChanged,
        kimiDisabled: args.kimiDisabled,
        miniMaxDisabled: args.miniMaxDisabled,
        miniMaxConfigChanged: args.miniMaxConfigChanged,
        grokDisabled: args.grokDisabled,
        geminiDisabled: args.geminiDisabled,
        cursorDisabled: args.cursorDisabled,
        zcodeSkipped: args.zcodeSkipped,
        zcodeMissingCredential: args.zcodeMissingCredential,
        zcodeConfigChanged: args.zcodeConfigChanged,
        mistralVibeSkipped: args.mistralVibeSkipped,
        withFetchingStatus
      }),
      deepseek: forkSlot('deepseek', changed.deepseek),
      fireworks: forkSlot('fireworks', changed.fireworks),
      deepinfra: forkSlot('deepinfra', changed.deepinfra),
      copilot: forkSlot('copilot', changed.copilot)
    })
  }
}

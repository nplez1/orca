import {
  deepSeekConfigFingerprint,
  forkApiKeyCredentialError
} from '../../fork/fork-provider-cycle'
import { providerDisabledUsageSnapshot } from '../disabled-usage-snapshot'
import {
  settleSiblingProviderFetch,
  settleSiblingProviderResult,
  type SettledProviderResult
} from '../service-sibling-provider-result'
import type { DeepSeekConfigResolver, DeepSeekResolvedConfig } from '../service-types'
import { errorMessage } from '../../../../shared/errors/error-message'
import { pendingOrDisabledSnapshot, type SiblingProviderHost } from './sibling-provider-host'
import { UsageConfigGeneration } from './usage-config-generation'

export class DeepSeekUsage {
  configResolver: DeepSeekConfigResolver | null = null
  readonly generation = new UsageConfigGeneration()

  constructor(
    private readonly host: Pick<
      SiblingProviderHost,
      | 'applyStalePolicy'
      | 'currentState'
      | 'isProviderUsageEnabled'
      | 'isUsageProviderDisabled'
      | 'providerUsageAbortSignal'
      | 'providerUsageGate'
      | 'trackActiveFailureStreak'
      | 'updateState'
      | 'withFetchingStatus'
    >
  ) {}

  async resolveConfig(): Promise<DeepSeekResolvedConfig> {
    // Why: a disabled provider must not read the credential store at all.
    if (this.host.isUsageProviderDisabled('deepseek')) {
      return { config: { apiKey: '', source: null }, error: null }
    }
    try {
      return {
        config: (await this.configResolver?.()) ?? { apiKey: '', source: null },
        error: null
      }
    } catch (error) {
      return { config: { apiKey: '', source: null }, error: errorMessage(error) }
    }
  }

  invalidateCredentialState(): void {
    this.host.providerUsageGate.clearSuspendedReading('deepseek')
    this.generation.invalidate()
    this.host.updateState({
      ...this.host.currentState(),
      deepseek: pendingOrDisabledSnapshot(this.host, 'deepseek')
    })
  }

  /** Same fork fetcher and credential-error shape as the full cycle's fork lane. */
  private fetchDeepSeek(
    resolved: DeepSeekResolvedConfig,
    signal: AbortSignal
  ): Promise<SettledProviderResult> {
    if (resolved.error) {
      return Promise.resolve({
        status: 'fulfilled',
        value: forkApiKeyCredentialError('deepseek', resolved.error)
      })
    }
    return settleSiblingProviderFetch(
      import('../../deepseek/deepseek-fetcher').then(({ fetchDeepSeekRateLimits }) =>
        signal.aborted
          ? providerDisabledUsageSnapshot('deepseek')
          : fetchDeepSeekRateLimits({ apiKey: resolved.config.apiKey, signal })
      )
    )
  }

  async runCycle(signal: AbortSignal, options?: { force?: boolean }): Promise<void> {
    // Why: a disabled provider is never polled; clear any prior reading and stop.
    if (this.host.isUsageProviderDisabled('deepseek')) {
      this.host.updateState({
        ...this.host.currentState(),
        deepseek: pendingOrDisabledSnapshot(this.host, 'deepseek')
      })
      return
    }
    if (signal.aborted || (!options?.force && !this.host.isProviderUsageEnabled('deepseek'))) {
      return
    }
    const providerSignal = this.host.providerUsageAbortSignal('deepseek')
    const fetchSignal = options?.force ? signal : AbortSignal.any([signal, providerSignal])
    const genAtStart = this.generation.current
    const resolved = await this.resolveConfig()
    const stillValid = () =>
      !signal.aborted &&
      (options?.force || (!providerSignal.aborted && this.host.isProviderUsageEnabled('deepseek')))
    if (!stillValid() || genAtStart !== this.generation.current) {
      return
    }
    const configChanged = this.generation.advance(deepSeekConfigFingerprint(resolved))
    const generation = this.generation.current
    const previous = this.host.currentState().deepseek
    this.host.updateState({
      ...this.host.currentState(),
      deepseek: this.host.withFetchingStatus(configChanged ? null : previous, 'deepseek')
    })
    const settled = await this.fetchDeepSeek(resolved, fetchSignal)
    if (!stillValid() || generation !== this.generation.current) {
      return
    }
    const deepseek = settleSiblingProviderResult('deepseek', settled)
    this.host.trackActiveFailureStreak('deepseek', deepseek)
    this.host.updateState({
      ...this.host.currentState(),
      deepseek: configChanged ? deepseek : this.host.applyStalePolicy(deepseek, previous)
    })
  }
}

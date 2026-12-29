import type { ProviderRateLimits } from '#shared/agent-usage/rate-limits/rate-limit-types'
import { errorMessage } from '#shared/errors/error-message'
import { readCopilotGhCredentialsForCycle } from '../../copilot/copilot-gh-credentials'
import { forkApiKeyCredentialError } from '../../fork/fork-provider-cycle'
import { resolveCopilotCycleCredentials } from '../service-copilot-cycle-credentials'
import type { CopilotRateLimitConfig, CopilotResolvedConfig } from '../service-types'
import { providerDisabledUsageSnapshot } from '../disabled-usage-snapshot'
import { hasKnownProvenanceChange } from '../service-result-policy'
import {
  settleSiblingProviderFetch,
  settleSiblingProviderResult,
  type SettledProviderResult
} from '../service-sibling-provider-result'
import type { SiblingProviderHost } from './sibling-provider-host'

const EMPTY_COPILOT_CONFIG: CopilotRateLimitConfig = { token: '', enterpriseSlug: '' }

type CopilotUsageFetchTask = {
  promise: Promise<SettledProviderResult>
  abort: () => void
  resolve: (settled: SettledProviderResult) => ProviderRateLimits | null
}

export class CopilotUsage {
  authConfigured = false

  constructor(
    private readonly host: Pick<
      SiblingProviderHost,
      | 'applyStalePolicy'
      | 'currentState'
      | 'forkProviders'
      | 'isProviderUsageEnabled'
      | 'isUsageProviderDisabled'
      | 'providerUsageAbortSignal'
      | 'trackActiveFailureStreak'
      | 'updateState'
      | 'withFetchingStatus'
    >
  ) {}

  /** Starts Copilot's part of a full cycle; the cycle applies what `resolve` returns. */
  start(signal: AbortSignal): CopilotUsageFetchTask {
    const enabledAtStart = this.host.isProviderUsageEnabled('copilot')
    const providerSignal = this.host.providerUsageAbortSignal('copilot')
    const previous = this.host.currentState().copilot
    const cycle = new AbortController()
    const fetchSignal = AbortSignal.any([signal, providerSignal, cycle.signal])
    const beforeFetch = enabledAtStart
      ? this.host.withFetchingStatus(previous, 'copilot')
      : providerDisabledUsageSnapshot('copilot')
    if (beforeFetch !== previous) {
      this.apply(beforeFetch)
    }
    const promise = settleSiblingProviderFetch(
      enabledAtStart
        ? import('../../providers/copilot/copilot-fetcher').then(
            async ({ fetchCopilotRateLimits }) => {
              if (fetchSignal.aborted) {
                return providerDisabledUsageSnapshot('copilot')
              }
              const result = await fetchCopilotRateLimits({ signal: fetchSignal })
              if (!fetchSignal.aborted) {
                this.authConfigured = result.configured
              }
              return result.rateLimits
            }
          )
        : Promise.resolve(beforeFetch)
    )
    return {
      promise,
      abort: () => cycle.abort(),
      resolve: (settled) => {
        const enabledNow = this.host.isProviderUsageEnabled('copilot')
        const shouldApply = enabledAtStart && enabledNow && !providerSignal.aborted
        const copilot = settleSiblingProviderResult('copilot', settled)
        if (shouldApply) {
          this.host.trackActiveFailureStreak('copilot', copilot)
        }
        if (!enabledNow) {
          return providerDisabledUsageSnapshot('copilot')
        }
        if (!shouldApply) {
          return this.host.currentState().copilot
        }
        return hasKnownProvenanceChange(previous, copilot)
          ? copilot
          : this.host.applyStalePolicy(copilot, previous)
      }
    }
  }

  async runCycle(signal: AbortSignal, options?: { force?: boolean }): Promise<void> {
    // Why: a disabled provider is never polled and must not read its credentials or gh sign-in.
    if (this.host.isUsageProviderDisabled('copilot')) {
      this.apply(providerDisabledUsageSnapshot('copilot'))
      return
    }
    if (signal.aborted || (!options?.force && !this.host.isProviderUsageEnabled('copilot'))) {
      return
    }
    const providerSignal = this.host.providerUsageAbortSignal('copilot')
    const copilotSignal = options?.force ? signal : AbortSignal.any([signal, providerSignal])
    const isCancelled = (): boolean =>
      signal.aborted ||
      (!options?.force && (providerSignal.aborted || !this.host.isProviderUsageEnabled('copilot')))
    const store = this.host.forkProviders.copilot
    const genAtStart = store.generation.current
    const resolved = await this.resolveConfig()
    if (isCancelled() || genAtStart !== store.generation.current) {
      return
    }
    // Why out of band: the full-cycle fork lane resolves the gh probe the same way, so the
    // per-provider refresh uses the same enterprise/entitlement credentials and config hash.
    const credentials = resolveCopilotCycleCredentials(resolved, readCopilotGhCredentialsForCycle())
    const configChanged = store.generation.advance(credentials.configHash)
    const generation = store.generation.current
    const previous = this.host.currentState().copilot
    this.apply(this.host.withFetchingStatus(configChanged ? null : previous, 'copilot'))
    const settled = await this.fetchCopilot(resolved, credentials, copilotSignal)
    if (isCancelled() || generation !== store.generation.current) {
      return
    }
    const copilot = settleSiblingProviderResult('copilot', settled)
    this.host.trackActiveFailureStreak('copilot', copilot)
    this.apply(configChanged ? copilot : this.host.applyStalePolicy(copilot, previous))
  }

  private async resolveConfig(): Promise<CopilotResolvedConfig> {
    const resolver = this.host.forkProviders.copilot.configResolver
    try {
      return {
        config: (await resolver?.()) ?? EMPTY_COPILOT_CONFIG,
        error: null
      }
    } catch (error) {
      return { config: EMPTY_COPILOT_CONFIG, error: errorMessage(error) }
    }
  }

  /** Same fork fetcher and credential-error shape as the full cycle's fork lane. */
  private async fetchCopilot(
    resolved: CopilotResolvedConfig,
    credentials: ReturnType<typeof resolveCopilotCycleCredentials>,
    signal: AbortSignal
  ): Promise<SettledProviderResult> {
    if (resolved.error) {
      return {
        status: 'fulfilled',
        value: forkApiKeyCredentialError('copilot', resolved.error)
      }
    }
    const { fetchCopilotRateLimits } = await import('../../copilot/copilot-fetcher')
    return settleSiblingProviderFetch(
      fetchCopilotRateLimits({
        token: credentials.token,
        enterpriseSlug: credentials.enterpriseSlug,
        source: credentials.source,
        signal
      })
    )
  }

  private apply(copilot: ProviderRateLimits): void {
    this.host.updateState({ ...this.host.currentState(), copilot })
  }
}

import type { ProviderRateLimits } from '../../../shared/agent-usage/rate-limits/rate-limit-types'
import { usageProviderPendingReadout } from '../../../shared/usage-providers/usage-provider-readouts'
import type { ActiveRateLimitProvider } from './service-types'
// A null slot means loading to readers; a disabled meter must settle instead.
export function disabledUsageSnapshot(
  provider: ProviderRateLimits['provider'],
  now: number = Date.now()
): ProviderRateLimits {
  return {
    provider,
    session: null,
    weekly: null,
    updatedAt: now,
    error: null,
    status: 'idle'
  }
}

/** Hidden placeholder a disabled provider resolves to, so a cycle can settle its slot without a network call. */
export function disabledUsageProviderSnapshot(
  provider: ActiveRateLimitProvider
): ProviderRateLimits {
  return {
    provider,
    session: null,
    weekly: null,
    ...usageProviderPendingReadout(provider),
    updatedAt: Date.now(),
    error: null,
    status: 'unavailable'
  }
}

const providerDisabledSnapshots = new Map<ProviderRateLimits['provider'], ProviderRateLimits>()

/** Stable unavailable snapshot for a disabled or hidden provider; identity marks disabled slots. */
export function providerDisabledUsageSnapshot(
  provider: ProviderRateLimits['provider']
): ProviderRateLimits {
  let snapshot = providerDisabledSnapshots.get(provider)
  if (!snapshot) {
    snapshot = {
      ...disabledUsageSnapshot(provider, 0),
      status: 'unavailable'
    }
    providerDisabledSnapshots.set(provider, snapshot)
  }
  return snapshot
}

import type { FeatureInteractionId } from '../../../../shared/feature-education/interactions/feature-interaction-catalog'
import type { GlobalSettings } from '../../../../shared/settings/global-settings-types'
import type { DisableableProviderId } from '../../../../shared/usage-provider-enablement'
import {
  isDisableableUsageProviderId,
  withUsageProviderDisabled
} from '../../../../shared/usage-provider-enablement'

/** Writes the persisted enabled/disabled set for the provider switches in AI Provider Accounts. */
export function useUsageProviderEnablement({
  disabledUsageProviders,
  updateSettings,
  recordFeatureInteraction
}: {
  disabledUsageProviders: readonly DisableableProviderId[]
  updateSettings: (updates: Partial<GlobalSettings>) => void
  recordFeatureInteraction: (featureId: FeatureInteractionId) => void
}): (providerId: DisableableProviderId, enabled: boolean) => void {
  // Why: persisted disabled set is the source of truth; toggling rewrites the whole
  // array so the canonical provider order and unknown-id filtering stay centralized.
  return (providerId, enabled) => {
    // Why metered only: the education tip is about usage tracking, which switching an
    // account-only provider does not turn on.
    if (isDisableableUsageProviderId(providerId)) {
      recordFeatureInteraction('usage-tracking')
    }
    updateSettings({
      disabledUsageProviders: withUsageProviderDisabled(
        disabledUsageProviders,
        providerId,
        !enabled
      )
    })
  }
}

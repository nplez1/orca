import type { ProviderRateLimits } from '../../../../../shared/agent-usage/rate-limits/rate-limit-types'
import type { GlobalSettings } from '../../../../../shared/settings/global-settings-types'
import { USAGE_PROVIDER_IDS } from '../../../../../shared/usage-provider-enablement'
import { hasUsageData as hasUsageWindowData } from '../../../../../shared/agent-usage/display/usage-provider-windows'
import {
  USAGE_PROVIDER_MANIFEST,
  USAGE_PROVIDER_MANIFEST_IDS
} from '../../../../../shared/usage-providers/usage-provider-manifest'
import {
  usageProviderConfiguredFlags,
  usageProviderPendingNeedsSetup,
  usageProviderPendingReadout
} from '../../../../../shared/usage-providers/usage-provider-readouts'
import {
  forkUsageHasData,
  type ForkUsageProviderSettings,
  type ForkUsageProviderSnapshots
} from '../fork-usage-providers'

export type UsageProviderSettings = Pick<
  GlobalSettings,
  'codexManagedAccounts' | 'claudeManagedAccounts' | 'opencodeSessionCookie'
> & {
  // Why: MiniMax/Grok sign-in live on disk, not in settings; main sets these each poll.
  minimaxCookieConfigured: boolean
  minimaxApiKeyConfigured: boolean
  // Main reports safeStorage plan-key presence so ZCode survives reload before the first poll.
  zcodePlanApiKeyConfigured: boolean
  // Main reports OpenCode key presence because the renderer cannot inspect its environment or CLI store.
  opencodeGoApiKeyConfigured: boolean
  grokAuthConfigured: boolean
  cursorAuthConfigured: boolean
} & ForkUsageProviderSettings

type UsageProviderSnapshots = {
  claude: ProviderRateLimits | null | undefined
  codex: ProviderRateLimits | null | undefined
  opencodeGo: ProviderRateLimits | null | undefined
  kimi: ProviderRateLimits | null | undefined
  minimax: ProviderRateLimits | null | undefined
  grok: ProviderRateLimits | null | undefined
  antigravity?: ProviderRateLimits | null
  cursor: ProviderRateLimits | null | undefined
  zcode?: ProviderRateLimits | null
  muse?: ProviderRateLimits | null
} & ForkUsageProviderSnapshots

type UsageProviderId = ProviderRateLimits['provider']

export function hasUsageData(provider: ProviderRateLimits): boolean {
  return Boolean(
    hasUsageWindowData(provider) ||
    // Why: an allowance-only plan (no percentage window) must still count as data, or
    // a configured enterprise account reads as "No usage data" again; the fork's
    // windowless credits providers join through their mapping.
    provider.allowance ||
    forkUsageHasData(provider)
  )
}
function isProviderSnapshotPending(provider: ProviderRateLimits | null | undefined): boolean {
  return provider == null || (provider.status === 'fetching' && !hasUsageData(provider))
}

// Hide unavailable/unproven snapshots; retain configured providers through transient errors to avoid flicker.
export function isProviderConfigured(
  provider: ProviderRateLimits | null | undefined
): provider is ProviderRateLimits {
  // Older main processes may omit newer provider keys during HMR.
  if (provider == null || provider.status === 'unavailable') {
    return false
  }
  if (provider.status === 'fetching' && !hasUsageData(provider)) {
    return false
  }
  return true
}

export function hasUsageProviderSettings(
  settings: Partial<UsageProviderSettings> | null | undefined
): boolean {
  if (!settings) {
    return false
  }
  // Why: a switched-off provider's durable setup must not count, or the status
  // bar keeps a pending bar for a provider the user explicitly disabled.
  return USAGE_PROVIDER_IDS.some((providerId) =>
    hasUsageProviderSettingsForProvider(providerId, settings)
  )
}

/** A provider the user switched off never shows a usage bar, however configured. */
export function isUsageProviderDisabledForBar(
  providerId: UsageProviderId,
  settings: Partial<UsageProviderSettings> | null | undefined
): boolean {
  return settings?.disabledUsageProviders?.includes(providerId) ?? false
}

export function hasUsageProviderSettingsForProvider(
  providerId: UsageProviderId,
  settings: Partial<UsageProviderSettings> | null | undefined
): boolean {
  if (!settings || isUsageProviderDisabledForBar(providerId, settings)) {
    return false
  }
  if (providerId === 'claude') {
    return (settings.claudeManagedAccounts?.length ?? 0) > 0
  }
  if (providerId === 'codex') {
    return (settings.codexManagedAccounts?.length ?? 0) > 0
  }
  if (providerId === 'opencode-go') {
    return (
      Boolean(settings.opencodeSessionCookie?.trim()) || hasConfiguredFlag(providerId, settings)
    )
  }
  return hasConfiguredFlag(providerId, settings)
}

function hasConfiguredFlag(
  providerId: ProviderRateLimits['provider'],
  settings: Partial<UsageProviderSettings>
): boolean {
  return usageProviderConfiguredFlags(providerId).some((flag) => settings[flag] === true)
}

export function createPendingProviderSnapshot(providerId: UsageProviderId): ProviderRateLimits {
  return {
    provider: providerId,
    session: null,
    weekly: null,
    ...usageProviderPendingReadout(providerId),
    updatedAt: 0,
    error: null,
    status: 'fetching'
  }
}

export function getVisibleUsageProvider(
  providerId: UsageProviderId,
  provider: ProviderRateLimits | null | undefined,
  settings: Partial<UsageProviderSettings> | null | undefined
): ProviderRateLimits | null {
  // Why: disabled must win over a live or in-flight snapshot, or a stale bar
  // lingers until the next cycle lands an `unavailable` result.
  if (isUsageProviderDisabledForBar(providerId, settings)) {
    return null
  }
  if (isProviderConfigured(provider)) {
    return provider
  }
  if (!hasUsageProviderSettingsForProvider(providerId, settings)) {
    return null
  }
  return provider ?? createPendingProviderSnapshot(providerId)
}

export function isUsageEmptyState(
  providers: UsageProviderSnapshots,
  settings: Partial<UsageProviderSettings> | null | undefined
): boolean {
  // Wait for settings hydration before offering setup that could contradict saved accounts.
  if (!settings) {
    return false
  }
  // Why: a disabled provider's null snapshot is not "pending" — it will never
  // settle, so it must not hold the setup CTA back forever.
  const pendingForBar = (providerId: ProviderRateLimits['provider']): boolean => {
    const entry = USAGE_PROVIDER_MANIFEST[providerId]
    // Why: an entry with no credential path has no read to wait for — its empty slot means "never
    // asked", not "asked, no answer yet". Upstream's Antigravity rule, opt-in since 0ec69247c2e.
    if (entry.credentials.length === 0) {
      return false
    }
    return (
      providers[entry.stateKey] !== undefined &&
      !isUsageProviderDisabledForBar(providerId, settings) &&
      !(
        usageProviderPendingNeedsSetup(providerId) &&
        !hasUsageProviderSettingsForProvider(providerId, settings)
      ) &&
      isProviderSnapshotPending(providers[entry.stateKey])
    )
  }
  if (USAGE_PROVIDER_MANIFEST_IDS.some((providerId) => pendingForBar(providerId))) {
    return false
  }
  return (
    !hasUsageProviderSettings(settings) &&
    USAGE_PROVIDER_MANIFEST_IDS.every(
      (providerId) => !isProviderConfigured(providers[USAGE_PROVIDER_MANIFEST[providerId].stateKey])
    )
  )
}

export function isAnyUsageProviderFetching(providers: UsageProviderSnapshots): boolean {
  return [
    providers.claude,
    providers.codex,
    providers.opencodeGo,
    providers.kimi,
    providers.antigravity,
    providers.minimax,
    providers.grok,
    providers.cursor,
    providers.zcode,
    providers.muse
  ].some((provider) => provider?.status === 'fetching')
}

export type AntigravityStatusBarToggleState = {
  remoteOwned: boolean
  antigravityUsageEnabled: boolean
  itemVisible: boolean
}

export type AntigravityStatusBarToggleAction = 'toggle-item' | 'request-enable' | 'disable-and-hide'

// Remote hosts enforce their own opt-in; local workspaces require this device's opt-in too.
export function isAntigravityStatusBarToggleChecked({
  remoteOwned,
  antigravityUsageEnabled,
  itemVisible
}: AntigravityStatusBarToggleState): boolean {
  return (remoteOwned || antigravityUsageEnabled) && itemVisible
}

// Remote visibility toggles never mutate local polling; hiding locally also stops local polling.
export function getAntigravityStatusBarToggleAction({
  remoteOwned,
  antigravityUsageEnabled,
  itemVisible
}: AntigravityStatusBarToggleState): AntigravityStatusBarToggleAction {
  if (remoteOwned) {
    return 'toggle-item'
  }
  if (!antigravityUsageEnabled) {
    return 'request-enable'
  }
  return itemVisible ? 'disable-and-hide' : 'toggle-item'
}

import type { TuiAgent } from '../../../../../shared/agent-launch/catalog/tui-agent'
import { isTuiAgentEnabled } from '../../../../../shared/agent-launch/catalog/tui-agent-selection'
import type {
  AntigravityAccountUsage,
  ProviderRateLimits,
  RateLimitState
} from '../../../../../shared/agent-usage/rate-limits/rate-limit-types'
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
  | 'codexManagedAccounts'
  | 'claudeManagedAccounts'
  | 'opencodeSessionCookie'
  | 'geminiCliOAuthEnabled'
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
  copilotAuthConfigured: boolean
  deepseekApiKeyConfigured?: boolean
  // Derived in the status bar from PATH detection, saved accounts, or remote sign-out status.
  antigravityConfigured?: boolean
  // Why kept: `USAGE_PROVIDER_MANIFEST` still names this flag, and `settings[flag]` has to index it.
  antigravityUsageConfigured?: boolean
} & ForkUsageProviderSettings

type UsageProviderSnapshots = {
  claude: ProviderRateLimits | null | undefined
  codex: ProviderRateLimits | null | undefined
  gemini: ProviderRateLimits | null | undefined
  opencodeGo: ProviderRateLimits | null | undefined
  kimi: ProviderRateLimits | null | undefined
  minimax: ProviderRateLimits | null | undefined
  grok: ProviderRateLimits | null | undefined
  antigravity?: ProviderRateLimits | null
  cursor: ProviderRateLimits | null | undefined
  copilot?: ProviderRateLimits | null
  zcode?: ProviderRateLimits | null
  muse?: ProviderRateLimits | null
  deepseek?: ProviderRateLimits | null
  mistralVibe?: ProviderRateLimits | null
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
export function isProviderSnapshotPending(
  provider: ProviderRateLimits | null | undefined
): boolean {
  return provider == null || (provider.status === 'fetching' && !hasUsageData(provider))
}

// Hide unavailable/unproven snapshots; retain configured providers through transient errors to avoid flicker.
export function isProviderConfigured(
  provider: ProviderRateLimits | null | undefined
): provider is ProviderRateLimits {
  // Older main processes may omit newer provider keys during HMR.
  if (provider == null) {
    return false
  }
  // A failed keyring probe alone doesn't establish a Vibe account.
  if (
    provider.provider === 'mistral-vibe' &&
    provider.usageMetadata?.failureKind === 'keychain-unavailable' &&
    !provider.usageMetadata.credentialSource
  ) {
    return false
  }
  // An API-key login with tracking on has today's spend to show in place of plan windows; chats
  // billing Google Cloud have that source to show.
  if (provider.status === 'unavailable') {
    return Boolean(provider.apiSpend || provider.usageMetadata?.chatBilledMethod)
  }
  // A refresh keeps the settled spend, which stays visible while it runs.
  if (provider.status === 'fetching' && !hasUsageData(provider) && !provider.apiSpend) {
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
  return (
    settings.geminiCliOAuthEnabled === true ||
    USAGE_PROVIDER_IDS.some((providerId) =>
      hasUsageProviderSettingsForProvider(providerId, settings)
    )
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
  if (providerId === 'gemini') {
    return settings.geminiCliOAuthEnabled === true
  }
  if (providerId === 'opencode-go') {
    return (
      Boolean(settings.opencodeSessionCookie?.trim()) || hasConfiguredFlag(providerId, settings)
    )
  }
  // Why: upstream renamed two flags the manifest rows still spell the old way.
  if (providerId === 'copilot') {
    return settings.copilotAuthConfigured === true
  }
  if (providerId === 'antigravity') {
    return settings.antigravityConfigured === true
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

export function isAntigravityUsageConfigured(options: {
  remoteOwned: boolean
  isWslOwner: boolean
  detectedAgentIds: readonly TuiAgent[] | null
  disabledTuiAgents: readonly TuiAgent[] | undefined
  antigravity: ProviderRateLimits | null | undefined
  antigravityAccounts: readonly AntigravityAccountUsage[] | undefined
}): boolean {
  const hasAccounts = (options.antigravityAccounts?.length ?? 0) > 0
  // Chats can bill a key or gcloud with no Google account saved at all.
  const chatsBilled = Boolean(options.antigravity?.usageMetadata?.chatBilledMethod)
  if (options.remoteOwned && !options.isWslOwner) {
    // Remote hosts publish providerDisabledUsageSnapshot (unavailable, updatedAt 0, no error/metadata) when disabled.
    const remoteDisabled =
      options.antigravity?.status === 'unavailable' &&
      options.antigravity.updatedAt === 0 &&
      options.antigravity.error === null &&
      options.antigravity.usageMetadata === undefined
    if (remoteDisabled) {
      return false
    }
    return (
      hasAccounts ||
      chatsBilled ||
      options.antigravity?.usageMetadata?.failureKind === 'missing-credentials'
    )
  }
  if (!isTuiAgentEnabled('antigravity', options.disabledTuiAgents)) {
    return false
  }
  if (options.isWslOwner) {
    return hasAccounts
  }
  // If the displayed runtime proved agy is missing, do not let another runtime's PATH detection override it.
  if (options.antigravity?.usageMetadata?.failureKind === 'cli-unavailable' && !hasAccounts) {
    return false
  }
  return options.detectedAgentIds?.includes('antigravity') === true || hasAccounts || chatsBilled
}

export function buildStatusBarUsageSettings(options: {
  rateLimits: RateLimitState
  settings: GlobalSettings | null | undefined
  remoteOwned: boolean
  isWslOwner: boolean
  detectedAgentIds: readonly TuiAgent[] | null
}): Partial<UsageProviderSettings> {
  const { rateLimits, settings, remoteOwned } = options
  // Use owner-specific durable setup flags; viewer credentials cannot establish remote configuration.
  return {
    ...(remoteOwned ? {} : settings),
    minimaxCookieConfigured: rateLimits.minimaxCookieConfigured,
    minimaxApiKeyConfigured: rateLimits.minimaxApiKeyConfigured,
    opencodeGoApiKeyConfigured: rateLimits.opencodeGoApiKeyConfigured,
    grokAuthConfigured: rateLimits.grokAuthConfigured,
    cursorAuthConfigured: rateLimits.cursorAuthConfigured,
    copilotAuthConfigured: rateLimits.copilotAuthConfigured,
    zcodePlanApiKeyConfigured: rateLimits.zcodePlanApiKeyConfigured,
    deepseekApiKeyConfigured: rateLimits.deepseekApiKeyConfigured,
    antigravityConfigured: isAntigravityUsageConfigured({
      remoteOwned,
      isWslOwner: options.isWslOwner,
      detectedAgentIds: options.detectedAgentIds,
      disabledTuiAgents: settings?.disabledTuiAgents,
      antigravity: rateLimits.antigravity,
      antigravityAccounts: rateLimits.antigravityAccounts
    })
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
  const mistralVibePendingForBar =
    providers.mistralVibe !== undefined &&
    !isUsageProviderDisabledForBar('mistral-vibe', settings) &&
    isProviderSnapshotPending(providers.mistralVibe)
  if (
    mistralVibePendingForBar ||
    USAGE_PROVIDER_MANIFEST_IDS.some((providerId) => pendingForBar(providerId))
  ) {
    return false
  }
  return (
    !hasUsageProviderSettings(settings) &&
    !isProviderConfigured(providers.mistralVibe) &&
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
    providers.copilot,
    providers.zcode,
    providers.muse,
    providers.deepseek,
    providers.mistralVibe
  ].some((provider) => provider?.status === 'fetching')
}

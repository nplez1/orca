import type { ProviderRateLimits } from './agent-usage/rate-limits/rate-limit-types'

/**
 * Which usage providers the user switched off.
 *
 * A disabled provider is neither queried (no usage/rate-limit poll) nor read from
 * installed tooling (no cursor-agent Keychain, `~/.codex/auth.json`, `gh` CLI,
 * Grok/Gemini/OpenCode auth files). Persisting the disabled set — rather than the
 * enabled set — keeps "enabled" the default for every provider a profile predates.
 *
 * Provider ids match `ProviderRateLimits['provider']` so the set can be handed
 * straight to the rate-limit service. Every provider the status bar can meter is
 * listed here and every entry has a switch in Settings' AI Provider Accounts;
 * `provider-accounts-sections.test.ts` holds the two in step.
 */
export const USAGE_PROVIDER_IDS = [
  'claude',
  'codex',
  'gemini',
  'opencode-go',
  'kimi',
  'minimax',
  'deepseek',
  'fireworks',
  'deepinfra',
  'copilot',
  'grok',
  'cursor',
  'zcode',
  'muse',
  // Metered again off by default: upstream restored the Antigravity usage read behind its opt-in
  // risk disclaimer (0ec69247c2e, #53523), and its switch is the one on the accounts section.
  'antigravity',
  'mistral-vibe'
] as const

export type DisableableUsageProviderId = (typeof USAGE_PROVIDER_IDS)[number]

/**
 * Providers whose only row in AI Provider Accounts is their accounts section: the
 * section manages accounts on the host rather than reporting a quota. They take the
 * same off switch, so a provider id can be switched off without a usage row of its
 * own — `antigravity` appears here and in `USAGE_PROVIDER_IDS`, metered by upstream.
 */
export const ACCOUNT_PROVIDER_IDS = ['opencode', 'devin', 'muse', 'antigravity'] as const

export type AccountProviderId = (typeof ACCOUNT_PROVIDER_IDS)[number]

export type DisableableProviderId = DisableableUsageProviderId | AccountProviderId

const METERED_PROVIDER_ID_SET: ReadonlySet<string> = new Set(USAGE_PROVIDER_IDS)

/**
 * Every provider id the persisted disabled set can hold, once each.
 *
 * Why deduplicated rather than concatenated: a provider can own both a usage meter and an
 * accounts row, and a repeated id would persist twice and break the canonical order.
 */
export const DISABLEABLE_PROVIDER_IDS: readonly DisableableProviderId[] = [
  ...USAGE_PROVIDER_IDS,
  ...ACCOUNT_PROVIDER_IDS.filter((providerId) => !METERED_PROVIDER_ID_SET.has(providerId))
]

// Why: a metered provider missing from this list would ship with a status-bar meter and
// no way to switch it off — the shape of the bug this set exists to prevent.
type MissingSwitchableProvider = Exclude<ProviderRateLimits['provider'], DisableableUsageProviderId>
const everyMeteredProviderIsSwitchable: [MissingSwitchableProvider] extends [never] ? true : never =
  true
void everyMeteredProviderIsSwitchable

const USAGE_PROVIDER_ID_SET: ReadonlySet<string> = new Set(USAGE_PROVIDER_IDS)
const DISABLEABLE_PROVIDER_ID_SET: ReadonlySet<string> = new Set(DISABLEABLE_PROVIDER_IDS)

export function isDisableableUsageProviderId(value: unknown): value is DisableableUsageProviderId {
  return typeof value === 'string' && USAGE_PROVIDER_ID_SET.has(value)
}

export function isDisableableProviderId(value: unknown): value is DisableableProviderId {
  return typeof value === 'string' && DISABLEABLE_PROVIDER_ID_SET.has(value)
}

/** Drops unknown ids and duplicates from a stored or hand-edited profile value. */
export function normalizeDisabledUsageProviders(value: unknown): DisableableProviderId[] {
  if (!Array.isArray(value)) {
    return []
  }
  const disabled = new Set<DisableableProviderId>()
  for (const entry of value) {
    if (isDisableableProviderId(entry)) {
      disabled.add(entry)
    }
  }
  // Canonical order keeps persisted profiles byte-stable across toggles.
  return DISABLEABLE_PROVIDER_IDS.filter((providerId) => disabled.has(providerId))
}

export function isUsageProviderDisabled(
  disabled: readonly string[] | null | undefined,
  providerId: DisableableProviderId
): boolean {
  return disabled?.includes(providerId) ?? false
}

export function withUsageProviderDisabled(
  disabled: readonly DisableableProviderId[] | null | undefined,
  providerId: DisableableProviderId,
  providerDisabled: boolean
): DisableableProviderId[] {
  const next = new Set(disabled ?? [])
  if (providerDisabled) {
    next.add(providerId)
  } else {
    next.delete(providerId)
  }
  return DISABLEABLE_PROVIDER_IDS.filter((id) => next.has(id))
}

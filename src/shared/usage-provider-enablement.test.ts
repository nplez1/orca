import { describe, expect, it } from 'vitest'
import {
  ACCOUNT_PROVIDER_IDS,
  DISABLEABLE_PROVIDER_IDS,
  USAGE_PROVIDER_IDS,
  isDisableableProviderId,
  isDisableableUsageProviderId,
  isUsageProviderDisabled,
  normalizeDisabledUsageProviders,
  withUsageProviderDisabled
} from './usage-provider-enablement'

describe('normalizeDisabledUsageProviders', () => {
  it('keeps only known provider ids', () => {
    expect(normalizeDisabledUsageProviders(['cursor', 'not-a-provider', 42, null])).toEqual([
      'cursor'
    ])
  })

  it('deduplicates and restores the canonical order', () => {
    expect(normalizeDisabledUsageProviders(['cursor', 'claude', 'cursor'])).toEqual([
      'claude',
      'cursor'
    ])
  })

  it('treats a non-array value as nothing disabled', () => {
    expect(normalizeDisabledUsageProviders(undefined)).toEqual([])
    expect(normalizeDisabledUsageProviders('cursor')).toEqual([])
    expect(normalizeDisabledUsageProviders({ cursor: true })).toEqual([])
  })
})

describe('withUsageProviderDisabled', () => {
  it('adds a provider while preserving canonical order', () => {
    expect(withUsageProviderDisabled(['grok'], 'claude', true)).toEqual(['claude', 'grok'])
  })

  it('removes a provider', () => {
    expect(withUsageProviderDisabled(['claude', 'grok'], 'claude', false)).toEqual(['grok'])
  })

  it('is a no-op when the desired state already holds', () => {
    expect(withUsageProviderDisabled(['cursor'], 'cursor', true)).toEqual(['cursor'])
    expect(withUsageProviderDisabled([], 'cursor', false)).toEqual([])
  })
})

describe('isUsageProviderDisabled', () => {
  it('reads the persisted disabled set, defaulting to enabled', () => {
    expect(isUsageProviderDisabled(['claude'], 'claude')).toBe(true)
    expect(isUsageProviderDisabled(['claude'], 'cursor')).toBe(false)
    expect(isUsageProviderDisabled(undefined, 'cursor')).toBe(false)
    expect(isUsageProviderDisabled(null, 'cursor')).toBe(false)
  })
})

describe('account rows in the same persisted set', () => {
  it('round-trips their ids in canonical order, metered first', () => {
    // Why antigravity sorts among the metered ids: upstream restored its usage read off by
    // default behind a risk disclaimer (0ec69247c2e, #53523), so it is metered again and keeps
    // its row here only for the accounts section that owns the opt-in.
    expect(normalizeDisabledUsageProviders(['antigravity', 'claude', 'devin', 'opencode'])).toEqual(
      ['claude', 'antigravity', 'opencode', 'devin']
    )
    expect(withUsageProviderDisabled(['claude'], 'devin', true)).toEqual(['claude', 'devin'])
    expect(isUsageProviderDisabled(['devin'], 'devin')).toBe(true)
  })

  it('persists each id once, so a provider with a row and a meter is not stored twice', () => {
    expect(new Set(DISABLEABLE_PROVIDER_IDS).size).toBe(DISABLEABLE_PROVIDER_IDS.length)
    for (const providerId of ACCOUNT_PROVIDER_IDS) {
      expect(DISABLEABLE_PROVIDER_IDS).toContain(providerId)
    }
    expect(isDisableableUsageProviderId('antigravity')).toBe(true)
    expect(normalizeDisabledUsageProviders(['antigravity'])).toEqual(['antigravity'])
  })

  it('keeps the unmetered account-only ids out of the metered id space', () => {
    // Why: they are not metered, so they must not widen USAGE_PROVIDER_IDS and its
    // parity guards — only the persisted set they share with the switch.
    for (const providerId of ['opencode', 'devin'] as const) {
      expect(USAGE_PROVIDER_IDS).not.toContain(providerId)
      expect(isDisableableUsageProviderId(providerId)).toBe(false)
      expect(isDisableableProviderId(providerId)).toBe(true)
      expect(DISABLEABLE_PROVIDER_IDS).toContain(providerId)
    }
  })
})

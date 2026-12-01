import { describe, expect, it } from 'vitest'
import {
  ACCOUNT_PROVIDER_IDS,
  USAGE_PROVIDER_IDS
} from '../../../../shared/usage-provider-enablement'
import { getProviderAccountsSections } from './provider-accounts-sections'
import { getAccountsPaneSearchEntries } from './accounts/accounts-search'
import { matchesSettingsSearch } from './search/settings-search'

describe('getProviderAccountsSections', () => {
  it('covers exactly the metered providers whose switch is a row of this catalog', () => {
    // Why: the pane's switch, the status bar's visibility and main's poll gate all
    // read USAGE_PROVIDER_IDS, so a provider missing from both catalogs is one the user
    // cannot switch off. A provider whose only row is its accounts section (ACCOUNT_PROVIDER_IDS,
    // where Antigravity's opt-in lives since upstream 0ec69247c2e) takes its switch
    // there instead, and `account-provider-sections.test.ts` holds that catalog disjoint.
    const meteredWithOwnRow = USAGE_PROVIDER_IDS.filter(
      // Compared one by one: ACCOUNT_PROVIDER_IDS is the narrower catalog, so includes() would not typecheck.
      (providerId) => !ACCOUNT_PROVIDER_IDS.some((id) => id === providerId)
    )
    expect(
      getProviderAccountsSections()
        .map((provider) => provider.id)
        .sort()
    ).toEqual([...meteredWithOwnRow].sort())
  })

  it('declares each provider once', () => {
    const ids = getProviderAccountsSections().map((provider) => provider.id)
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('leaves no switchable provider without a switch in one of the two catalogs', () => {
    // Why here as well as in account-provider-sections.test.ts: the two catalogs must partition
    // USAGE_PROVIDER_IDS between them, so a provider added upstream cannot land in neither.
    const ids = new Set([
      ...getProviderAccountsSections().map((provider) => provider.id),
      ...ACCOUNT_PROVIDER_IDS
    ])
    expect([...USAGE_PROVIDER_IDS].filter((providerId) => !ids.has(providerId))).toEqual([])
  })

  it('gives every provider a search entry, so search cannot hide it', () => {
    for (const provider of getProviderAccountsSections()) {
      expect(provider.searchEntries().length).toBeGreaterThan(0)
    }
  })

  it('reaches every provider from the pane-wide search catalog', () => {
    const catalog = getAccountsPaneSearchEntries()
    for (const provider of getProviderAccountsSections()) {
      for (const entry of provider.searchEntries()) {
        expect(catalog).toContainEqual(entry)
      }
    }
  })

  it('matches its own search entries, so no provider is unreachable by search', () => {
    for (const provider of getProviderAccountsSections()) {
      const title = provider.searchEntries()[0].title
      expect(matchesSettingsSearch(title, provider.searchEntries())).toBe(true)
    }
  })
})

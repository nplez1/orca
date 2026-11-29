import { describe, expect, it } from 'vitest'
import { ACCOUNT_PROVIDER_IDS } from '../../../../shared/usage-provider-enablement'
import { getAccountProviderSections } from './account-provider-sections'
import { getProviderAccountsSections } from './provider-accounts-sections'
import { getAccountsPaneSearchEntries } from './accounts/accounts-search'
import { matchesSettingsSearch } from './search/settings-search'

describe('getAccountProviderSections', () => {
  it('covers exactly the account-only providers, once each', () => {
    const ids = getAccountProviderSections().map((provider) => provider.id)

    expect(ids.sort()).toEqual([...ACCOUNT_PROVIDER_IDS].sort())
    expect(new Set(ids).size).toBe(ids.length)
  })

  it('stays disjoint from the metered catalog, so no provider renders twice', () => {
    const metered = new Set<string>(getProviderAccountsSections().map((provider) => provider.id))
    for (const provider of getAccountProviderSections()) {
      expect(metered.has(provider.id)).toBe(false)
    }
  })

  it('gives every provider a search entry the pane-wide catalog carries', () => {
    const catalog = getAccountsPaneSearchEntries()
    for (const provider of getAccountProviderSections()) {
      const entries = provider.searchEntries()
      expect(entries.length).toBeGreaterThan(0)
      for (const entry of entries) {
        expect(catalog).toContainEqual(entry)
      }
    }
  })

  it('matches its own search entries, so no provider is unreachable by search', () => {
    for (const provider of getAccountProviderSections()) {
      const entries = provider.searchEntries()
      expect(matchesSettingsSearch(entries[0].title, entries)).toBe(true)
      // A user who typed the provider name before this change keeps finding its section.
      expect(matchesSettingsSearch(provider.id, entries)).toBe(true)
    }
  })

  it('promises a page read rather than a usage query in its switch copy', () => {
    // Why: these providers have no meter, and the OpenCode Go meter reads the managed
    // OpenCode profiles — so an off switch must not claim Orca never reads them at all.
    for (const provider of getAccountProviderSections()) {
      expect(provider.switchLabel).toContain(provider.title)
      expect(provider.offNotice).toContain(provider.title)
      expect(provider.switchHint).not.toMatch(/for usage/i)
      expect(provider.offNotice).not.toMatch(/for usage/i)
    }
  })

  it('renders a body for every provider, since its account controls live there', () => {
    for (const provider of getAccountProviderSections()) {
      expect(typeof provider.renderBody).toBe('function')
    }
  })
})

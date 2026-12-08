import { describe, expect, it } from 'vitest'
import { getAppearancePaneSearchEntries, getThemeEntries } from '../appearance/appearance-search'
import { getSettingsSearchTitleMatchRanges } from '../navigation/settings-search-results'
import { getTerminalTypographySearchEntries } from '../terminal/appearance/terminal-typography-search'
import {
  getSettingsSectionSearchEntries,
  matchesSettingsSearch,
  rankSettingsSearchItems,
  scoreSettingsSearch,
  scoreSettingsSearchPhrase,
  type SettingsSearchEntry
} from './settings-search'

const themeEntry: SettingsSearchEntry = {
  title: 'Theme',
  description: 'Choose how Orca looks in the app window.',
  keywords: ['dark', 'light', 'system']
}

function scoreEntry(query: string, entry: SettingsSearchEntry): number {
  return scoreSettingsSearch(query, entry, { firstEntryIsPane: false })
}

describe('settings search multi-word queries', () => {
  it('matches when the words live in different fields of one entry', () => {
    expect(matchesSettingsSearch('dark theme', themeEntry)).toBe(true)
    expect(matchesSettingsSearch('theme dark', themeEntry)).toBe(true)
  })

  it('finds the appearance theme setting', () => {
    expect(matchesSettingsSearch('dark theme', getThemeEntries())).toBe(true)
  })

  it('finds the terminal font size setting in any word order', () => {
    expect(matchesSettingsSearch('font size terminal', getTerminalTypographySearchEntries())).toBe(
      true
    )
    expect(matchesSettingsSearch('terminal font size', getTerminalTypographySearchEntries())).toBe(
      true
    )
  })

  it('splits on runs of whitespace', () => {
    expect(matchesSettingsSearch('dark   theme', themeEntry)).toBe(true)
    expect(matchesSettingsSearch('dark\ttheme', themeEntry)).toBe(true)
  })

  it('matches a query that repeats one word', () => {
    expect(matchesSettingsSearch('theme theme', themeEntry)).toBe(true)
  })

  it('returns nothing when one word matches nothing', () => {
    expect(scoreSettingsSearch('dark zzz', themeEntry)).toBe(0)
    expect(matchesSettingsSearch('dark theme zzz', getThemeEntries())).toBe(false)
  })

  it('keeps the Appearance pane reachable from the search box', () => {
    const appearanceSectionEntries = getSettingsSectionSearchEntries({
      title: 'Appearance',
      description: 'Theme, zoom, app and terminal appearance, sidebars, and status bar.',
      searchEntries: getAppearancePaneSearchEntries()
    })
    expect(matchesSettingsSearch('dark theme', appearanceSectionEntries)).toBe(true)
  })

  // Why: a section header owns no rows, so a header-only word match would show an empty pane.
  it('does not split words across a section header title and description', () => {
    const sectionEntries = getSettingsSectionSearchEntries({
      title: 'Appearance',
      description: 'Theme, zoom, app and terminal appearance, sidebars, and status bar.',
      searchEntries: [{ title: 'App icon', description: 'Choose the dock icon.' }]
    })
    expect(matchesSettingsSearch('theme zoom', sectionEntries)).toBe(false)
    expect(matchesSettingsSearch('theme', sectionEntries)).toBe(true)
  })
})

describe('settings search ranking', () => {
  const tiersEntry: SettingsSearchEntry = {
    title: 'Theme',
    description: 'Appearance colors',
    keywords: ['dark']
  }

  it('keeps exact > prefix > substring and pane title > setting title > description > keyword', () => {
    expect(scoreSettingsSearch('theme', tiersEntry)).toBeGreaterThan(
      scoreSettingsSearch('them', tiersEntry)
    )
    expect(scoreSettingsSearch('them', tiersEntry)).toBeGreaterThan(
      scoreSettingsSearch('hem', tiersEntry)
    )
    const paneScore = scoreSettingsSearch('terminal', [
      { title: 'Terminal' },
      { title: 'Terminal font' }
    ])
    const settingTitleScore = scoreSettingsSearch('font', [{ title: 'Other' }, { title: 'Font' }])
    const descriptionScore = scoreSettingsSearch('default', [
      { title: 'Font size', description: 'Default' }
    ])
    const keywordScore = scoreSettingsSearch('typography', [
      { title: 'Font size', keywords: ['typography'] }
    ])
    expect(paneScore).toBeGreaterThan(settingTitleScore)
    expect(settingTitleScore).toBeGreaterThan(descriptionScore)
    expect(descriptionScore).toBeGreaterThan(keywordScore)
  })

  it('ranks a whole-phrase hit above a word-by-word hit', () => {
    const items: { id: string; entries: SettingsSearchEntry }[] = [
      { id: 'words', entries: { title: 'Font', description: 'size' } },
      { id: 'phrase', entries: { title: 'Font size' } }
    ]
    const ranked = rankSettingsSearchItems('font size', items, (item) => item.entries)
    expect(ranked.map(({ item }) => item.id)).toEqual(['phrase', 'words'])
  })

  // Why: terminal theme target intent reads labels, so "dark mode theme" must not pick "Match dark mode".
  it('can match a label on the whole query only', () => {
    const lightThemeLabels: SettingsSearchEntry[] = [
      { title: 'Match dark mode', keywords: ['theme', 'light mode'] }
    ]
    expect(scoreSettingsSearch('dark mode theme', lightThemeLabels)).toBeGreaterThan(0)
    expect(scoreSettingsSearchPhrase('dark mode theme', lightThemeLabels)).toBe(0)
  })
})

describe('settings search all-words fallback', () => {
  it('matches every query word within one entry and ranks below whole-query hits', () => {
    const localized = {
      title: 'GitHub Copilot 用量',
      keywords: ['github', 'copilot', '用量', 'usage']
    }

    expect(scoreEntry('GitHub Copilot usage', localized)).toBe(100)
    // A pane entry reached only through the fallback must not take pane-title rank.
    expect(scoreSettingsSearch('GitHub Copilot usage', localized)).toBe(100)
    const laterWholeQueryHit = { title: 'xx github copilot usage xx' }
    expect(scoreSettingsSearch('GitHub Copilot usage', [localized, laterWholeQueryHit])).toBe(600)
    expect(
      scoreSettingsSearch('github balance', [
        { title: 'a', keywords: ['github'] },
        { title: 'b', keywords: ['balance'] }
      ])
    ).toBe(0)
    expect(getSettingsSearchTitleMatchRanges(localized.title, 'GitHub Copilot usage')).toEqual([])
  })

  it('requires short words to match whole words and longer words to prefix one', () => {
    const optional = { title: 'Optional', keywords: ['status bar'] }
    expect(scoreEntry('on us', optional)).toBe(0)
    expect(scoreEntry('a us', optional)).toBe(0)
    expect(scoreEntry('credits ai', { title: 'AI credits' })).toBe(100)
    expect(scoreEntry('github copil', { title: 'Copilot', keywords: ['github'] })).toBe(100)
    expect(scoreEntry('github copil', { title: 'Copilot' })).toBe(0)
    const version = { title: 'Version', keywords: ['1234'] }
    expect(scoreEntry('version 12', version)).toBe(0)
    expect(scoreEntry('version 123', version)).toBe(100)
  })

  it('splits words on punctuation, any whitespace, and unspaced-script boundaries', () => {
    expect(scoreEntry('ai-credits', { title: 'AI credits' })).toBe(100)
    expect(scoreEntry("don't", { title: 'Don T settings' })).toBe(100)
    expect(scoreEntry('Claude　使用量', { title: 'Claude 使用量' })).toBe(100)
    expect(scoreEntry('Claude\t使用量', { title: 'Claude 使用量' })).toBe(100)
    expect(scoreEntry('İD lookup', { title: 'Lookup', keywords: ['id'] })).toBe(100)
    expect(scoreEntry('ai额度', { title: 'AI', keywords: ['额度'] })).toBe(100)
    expect(scoreEntry('アカウント残高 x', { title: 'アカウント残高', keywords: ['x'] })).toBe(100)
    expect(scoreEntry('lımit x', { title: 'Limit', keywords: ['x'] })).toBe(0)
    expect(scoreEntry('café x', { title: 'Cafe', keywords: ['x'] })).toBe(0)
  })

  it('keeps combining marks and variation selectors attached across script boundaries', () => {
    expect(scoreSettingsSearch('漢\uFE00', { title: '漢', keywords: ['仮\uFE00'] })).toBe(0)
    expect(scoreEntry('漢\uFE00ai', { title: '漢', keywords: ['仮\uFE00', 'ai'] })).toBe(0)
    expect(scoreEntry('漢\uFE00ai', { title: '漢\uFE00', keywords: ['ai'] })).toBe(100)
    expect(scoreEntry('e\u0301额度', { title: 'e\u0301', keywords: ['额度'] })).toBe(100)
  })

  it('caps the fallback at eight distinct words without capping whole-query matches', () => {
    const entry = {
      title: 't',
      keywords: ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel', 'india']
    }
    const eightWords = 'alpha bravo charlie delta echo foxtrot golf hotel'
    expect(scoreEntry(eightWords, entry)).toBe(100)
    expect(scoreEntry(`${eightWords} india`, entry)).toBe(0)
    expect(scoreEntry('usage usage', { title: 'x', keywords: ['usage'] })).toBe(100)
    const sentence = 'one two three four five six seven eight nine ten eleven twelve'
    expect(scoreEntry(sentence, { title: 'x', description: sentence })).toBe(500)
  })
})

import { translate } from '@/i18n/i18n'
import { searchKeywords } from './search/settings-search-keywords'
import { createLocalizedCatalog } from '@/i18n/localized-catalog'

export const getAgentSessionSearchSearchEntries = createLocalizedCatalog(() => [
  {
    title: translate(
      'auto.components.settings.agent-session-search-search.title',
      'Session History Search'
    ),
    description: translate(
      'auto.components.settings.agent-session-search-search.description',
      'Index agent session transcripts so conversations are searchable on this machine.'
    ),
    keywords: [
      ...searchKeywords([
        ['auto.components.settings.agent-session-search-search.session', 'session']
      ]),
      ...searchKeywords([
        ['auto.components.settings.agent-session-search-search.history', 'history']
      ]),
      ...searchKeywords([
        ['auto.components.settings.agent-session-search-search.search', 'search']
      ]),
      ...searchKeywords([
        ['auto.components.settings.agent-session-search-search.transcript', 'transcript']
      ]),
      ...searchKeywords([['auto.components.settings.agent-session-search-search.index', 'index']]),
      ...searchKeywords([
        ['auto.components.settings.agent-session-search-search.conversation', 'conversation']
      ]),
      ...searchKeywords([
        ['auto.components.settings.agent-session-search-search.content', 'content']
      ]),
      ...searchKeywords([
        ['auto.components.settings.agent-session-search-search.retention', 'retention']
      ])
    ]
  }
])

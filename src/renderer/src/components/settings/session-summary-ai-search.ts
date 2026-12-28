import { translate } from '@/i18n/i18n'
import { searchKeywords } from './search/settings-search-keywords'
import { createLocalizedCatalog } from '@/i18n/localized-catalog'

export const getSessionSummaryAiSearchEntries = createLocalizedCatalog(() => [
  {
    title: translate('settings.sessionSummaryAi.title', 'Session summaries'),
    description: translate(
      'settings.sessionSummaryAi.description',
      'The agent and model that summarize a session in the Summary tab. A fold runs only while that tab is open, reads only what was added since the last fold, and its result is cached.'
    ),
    keywords: [
      ...searchKeywords([['settings.sessionSummaryAi.keyword.summary', 'summary']]),
      ...searchKeywords([['settings.sessionSummaryAi.keyword.agent', 'agent']]),
      ...searchKeywords([['settings.sessionSummaryAi.keyword.model', 'model']]),
      ...searchKeywords([['settings.sessionSummaryAi.keyword.transcript', 'transcript']])
    ]
  }
])

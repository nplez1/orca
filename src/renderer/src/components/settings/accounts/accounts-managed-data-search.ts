import type { SettingsSearchEntry } from '../search/settings-search'
import { translate } from '@/i18n/i18n'
import { translateSearchKeyword } from '../search/settings-search-keywords'
import { createLocalizedCatalog } from '@/i18n/localized-catalog'

// Why the literal ids: the pane-wide catalog imports these, so importing its section-id
// map back here would close an import cycle.
export const getAccountsOpenCodeManagedSearchEntries = createLocalizedCatalog(
  (): SettingsSearchEntry[] => [
    {
      targetSectionId: 'accounts-opencode',
      title: translate(
        'auto.components.settings.accounts.search.managedOpenCode',
        'OpenCode accounts'
      ),
      description: translate(
        'auto.components.settings.accounts.search.managedOpenCodeDescription',
        'Select which managed OpenCode account new agent launches use on the Orca host.'
      ),
      keywords: [
        ...translateSearchKeyword('auto.lib.agent.catalog.e7a4ca5103', 'OpenCode'),
        ...translateSearchKeyword('auto.components.settings.accounts.search.06662af91e', 'account'),
        ...translateSearchKeyword(
          'auto.components.settings.accounts.search.managedKeyword',
          'managed'
        ),
        ...translateSearchKeyword('auto.components.settings.accounts.search.a9f3d7b5c8', 'login')
      ]
    }
  ]
)

export const getAccountsDevinManagedSearchEntries = createLocalizedCatalog(
  (): SettingsSearchEntry[] => [
    {
      targetSectionId: 'accounts-devin',
      title: translate('auto.components.settings.accounts.search.managedDevin', 'Devin accounts'),
      description: translate(
        'auto.components.settings.accounts.search.managedDevinDescription',
        'Select which managed Devin account new agent launches use on the Orca host.'
      ),
      keywords: [
        ...translateSearchKeyword('auto.lib.agent.catalog.fc80296033', 'Devin'),
        ...translateSearchKeyword('auto.components.settings.accounts.search.06662af91e', 'account'),
        ...translateSearchKeyword(
          'auto.components.settings.accounts.search.managedKeyword',
          'managed'
        ),
        ...translateSearchKeyword('auto.components.settings.accounts.search.a9f3d7b5c8', 'login')
      ]
    }
  ]
)

import { createLocalizedCatalog } from '@/i18n/localized-catalog'
import { translate } from '@/i18n/i18n'
import { translateSearchKeyword } from '../search/settings-search-keywords'
import {
  getProviderUsageStatusBarToggleEntries,
  type StatusBarToggleSearchEntry
} from '../appearance-status-bar-provider-toggles'
import { getMuseStatusBarToggleSearchEntry } from './appearance-status-bar-muse-toggle-search'
import { getMistralVibeStatusBarToggleSearchEntry } from './appearance-status-bar-mistral-vibe-toggle-search'
import { getGitBlameStatusBarToggleSearchEntry } from './appearance-status-bar-git-blame-toggle-search'

export const getStatusBarToggles = createLocalizedCatalog(
  (): readonly StatusBarToggleSearchEntry[] => [
    ...getProviderUsageStatusBarToggleEntries(),
    getMistralVibeStatusBarToggleSearchEntry(),
    {
      id: 'gemini',
      title: translate('auto.components.settings.appearance.search.585be839e9', 'Gemini usage'),
      description: translate(
        'auto.components.settings.appearance.search.9660c5b2f1',
        'Show Gemini token and cost usage in the status bar.'
      ),
      keywords: [
        ...translateSearchKeyword(
          'auto.components.settings.appearance.search.896eb53fd4',
          'status bar'
        ),
        ...translateSearchKeyword(
          'auto.components.settings.appearance.search.2804a920ad',
          'gemini'
        ),
        ...translateSearchKeyword('auto.components.settings.appearance.search.00a028f25f', 'usage'),
        ...translateSearchKeyword(
          'auto.components.settings.appearance.search.afbb6a3767',
          'tokens'
        ),
        ...translateSearchKeyword('auto.components.settings.appearance.search.edbf0f63a0', 'cost'),
        ...translateSearchKeyword('auto.components.settings.appearance.search.51b0ccd6a2', 'google')
      ],
      toggleDescription: translate(
        'settings.appearance.statusBar.geminiToggleDescription',
        'Tokens and cost for the active workspace.'
      )
    },
    getMuseStatusBarToggleSearchEntry(),
    {
      id: 'ssh',
      title: translate('auto.components.settings.appearance.search.20b33a61c8', 'Remote hosts'),
      description: translate(
        'auto.components.settings.appearance.search.f17d66d0d2',
        'Show remote host connection status in the status bar.'
      ),
      keywords: [
        ...translateSearchKeyword(
          'auto.components.settings.appearance.search.896eb53fd4',
          'status bar'
        ),
        ...translateSearchKeyword('auto.components.settings.appearance.search.6ecad74eb3', 'ssh'),
        ...translateSearchKeyword(
          'auto.components.settings.appearance.search.a278406ed5',
          'remote'
        ),
        ...translateSearchKeyword(
          'auto.components.settings.appearance.search.f4997e0f8a',
          'connection'
        ),
        ...translateSearchKeyword('auto.components.settings.appearance.search.fe192b060e', 'host')
      ],
      toggleDescription: translate(
        'settings.appearance.statusBar.sshToggleDescription',
        'Connection status for SSH and remote Orca hosts.'
      )
    },
    {
      id: 'resource-usage',
      title: translate('auto.components.settings.appearance.search.b8dc238d07', 'Resource manager'),
      description: translate(
        'auto.components.settings.appearance.search.81ef5abc2f',
        'Check CPU, memory, terminals and workspace disk usage from the status bar.'
      ),
      keywords: [
        ...translateSearchKeyword(
          'auto.components.settings.appearance.search.896eb53fd4',
          'status bar'
        ),
        ...translateSearchKeyword(
          'auto.components.settings.appearance.search.c690a15849',
          'resource'
        ),
        ...translateSearchKeyword(
          'auto.components.settings.appearance.search.9c4d5f0894',
          'manager'
        ),
        ...translateSearchKeyword(
          'auto.components.settings.appearance.search.4355f18ac6',
          'memory'
        ),
        ...translateSearchKeyword('auto.components.settings.appearance.search.4ddbde4999', 'cpu'),
        ...translateSearchKeyword(
          'auto.components.settings.appearance.search.96b4fb0064',
          'terminal'
        ),
        ...translateSearchKeyword('auto.components.settings.appearance.search.90bdc043ea', 'disk'),
        ...translateSearchKeyword('auto.components.settings.appearance.search.cb1cc62cf8', 'space')
      ],
      toggleDescription: translate(
        'settings.appearance.statusBar.resourceUsageToggleDescription',
        'Open Resource Manager for CPU, memory, sessions, daemon controls and disk scans.'
      )
    },
    {
      id: 'ports',
      title: translate('auto.components.settings.appearance.search.cf409b6c4d', 'Ports'),
      description: translate(
        'auto.components.settings.appearance.search.0ececfa190',
        'Show live workspace ports in the status bar.'
      ),
      keywords: [
        ...translateSearchKeyword(
          'auto.components.settings.appearance.search.896eb53fd4',
          'status bar'
        ),
        ...translateSearchKeyword('auto.components.settings.appearance.search.006e67b279', 'ports'),
        ...translateSearchKeyword(
          'auto.components.settings.appearance.search.46d21eef62',
          'localhost'
        ),
        ...translateSearchKeyword(
          'auto.components.settings.appearance.search.43cfba3b95',
          'server'
        ),
        ...translateSearchKeyword(
          'auto.components.settings.appearance.search.dc02c8759d',
          'workspace'
        )
      ],
      toggleDescription: translate(
        'settings.appearance.statusBar.portsToggleDescription',
        'See workspace ports and external listeners.'
      )
    },
    getGitBlameStatusBarToggleSearchEntry()
  ]
)

import type { SettingsSearchEntry } from '../search/settings-search'
import { getAdvancedNetworkSearchEntries } from './network/advanced-network-search'
import { createLocalizedCatalog } from '@/i18n/localized-catalog'
import { translate } from '@/i18n/i18n'
import { translateSearchKeyword } from '../search/settings-search-keywords'

export const getAdvancedSearchEntry = createLocalizedCatalog(
  () =>
    ({
      http1Compatibility: {
        title: translate(
          'auto.components.settings.advanced.search.11eea3da72',
          'HTTP/1.1 Compatibility'
        ),
        description: translate(
          'auto.components.settings.advanced.search.585f56fae0',
          'Use HTTP/1.1 for Electron networking when HTTP/2 fails behind a proxy.'
        ),
        keywords: [
          ...translateSearchKeyword(
            'auto.components.settings.advanced.search.e04e9db503',
            'advanced'
          ),
          ...translateSearchKeyword(
            'auto.components.settings.advanced.search.2b4d26d11e',
            'networking'
          ),
          ...translateSearchKeyword(
            'auto.components.settings.advanced.search.4d44352eea',
            'network'
          ),
          ...translateSearchKeyword('auto.components.settings.advanced.search.48a1c8f534', 'http'),
          ...translateSearchKeyword('auto.components.settings.advanced.search.4b4ae4345a', 'http2'),
          ...translateSearchKeyword(
            'auto.components.settings.advanced.search.a0f71bd909',
            'http/2'
          ),
          ...translateSearchKeyword('auto.components.settings.advanced.search.f8ff125ebe', 'http1'),
          ...translateSearchKeyword(
            'auto.components.settings.advanced.search.621233008b',
            'http/1.1'
          ),
          ...translateSearchKeyword(
            'auto.components.settings.advanced.search.65bf6af262',
            'compatibility'
          ),
          ...translateSearchKeyword('auto.components.settings.advanced.search.f98a60af11', 'proxy'),
          ...translateSearchKeyword('auto.components.settings.advanced.search.4383251647', 'vpn'),
          ...translateSearchKeyword(
            'auto.components.settings.advanced.search.79e0947e95',
            'support'
          ),
          ...translateSearchKeyword(
            'auto.components.settings.advanced.search.6576fce4d2',
            'troubleshooting'
          ),
          ...translateSearchKeyword(
            'auto.components.settings.advanced.search.e61ed8ab33',
            'updates'
          ),
          ...translateSearchKeyword(
            'auto.components.settings.advanced.search.a7002e1ac4',
            'updater'
          )
        ]
      },
      uiHangDiagnostics: {
        title: translate('auto.components.settings.advanced.search.644da2eee3', 'UI Hang Logging'),
        description: translate(
          'auto.components.settings.advanced.search.8fabd940ab',
          'Record UI-thread stalls and window freezes to a log file for troubleshooting.'
        ),
        keywords: [
          ...translateSearchKeyword(
            'auto.components.settings.advanced.search.e04e9db503',
            'advanced'
          ),
          ...translateSearchKeyword('auto.components.settings.advanced.search.6f65714112', 'debug'),
          ...translateSearchKeyword('auto.components.settings.advanced.search.b2f94335b1', 'hang'),
          ...translateSearchKeyword(
            'auto.components.settings.advanced.search.20e4fb106c',
            'freeze'
          ),
          ...translateSearchKeyword(
            'auto.components.settings.advanced.search.2046f3a33e',
            'unresponsive'
          ),
          ...translateSearchKeyword('auto.components.settings.advanced.search.70e4c7cdc0', 'jank'),
          ...translateSearchKeyword('auto.components.settings.advanced.search.74e2892304', 'log'),
          ...translateSearchKeyword(
            'auto.components.settings.advanced.search.47b1470553',
            'diagnostics'
          ),
          ...translateSearchKeyword(
            'auto.components.settings.advanced.search.6576fce4d2',
            'troubleshooting'
          )
        ]
      },
      uninstall: {
        title: translate('settings.uninstall.title', 'Uninstall Orca'),
        description: translate(
          'settings.uninstall.searchDescription',
          'Remove agent hooks, the orca command, the orca serve server and hooks on SSH hosts.'
        ),
        keywords: [
          ...translateSearchKeyword('settings.uninstall.keywords.uninstall', 'uninstall'),
          ...translateSearchKeyword('settings.uninstall.keywords.remove', 'remove'),
          ...translateSearchKeyword('settings.uninstall.keywords.delete', 'delete'),
          ...translateSearchKeyword('settings.uninstall.keywords.cleanup', 'cleanup'),
          ...translateSearchKeyword('settings.uninstall.keywords.hooks', 'hooks')
        ]
      },
      deleteAccount: {
        title: translate('settings.deleteAccount.title', 'Delete Orca account'),
        description: translate(
          'settings.deleteAccount.description',
          'Permanently deletes your Orca account and its cloud data.'
        ),
        keywords: [
          ...translateSearchKeyword(
            'settings.deleteAccount.keywords.deleteAccount',
            'delete account'
          ),
          ...translateSearchKeyword(
            'settings.deleteAccount.keywords.removeAccount',
            'remove account'
          ),
          ...translateSearchKeyword('settings.deleteAccount.keywords.erase', 'erase'),
          ...translateSearchKeyword(
            'settings.deleteAccount.keywords.closeAccount',
            'close account'
          ),
          ...translateSearchKeyword('settings.deleteAccount.keywords.gdpr', 'GDPR')
        ]
      }
    }) satisfies Record<string, SettingsSearchEntry>
)

export function getAdvancedPaneSearchEntries(
  options: { includeDeleteAccount?: boolean } = {}
): SettingsSearchEntry[] {
  return [
    ...getAdvancedNetworkSearchEntries(),
    getAdvancedSearchEntry().http1Compatibility,
    getAdvancedSearchEntry().uiHangDiagnostics,
    getAdvancedSearchEntry().uninstall,
    ...(options.includeDeleteAccount ? [getAdvancedSearchEntry().deleteAccount] : [])
  ]
}

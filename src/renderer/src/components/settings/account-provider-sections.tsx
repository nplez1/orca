import type { ReactNode } from 'react'
import type { AccountProviderId } from '../../../../shared/usage-provider-enablement'
import type { RuntimeClientTarget } from '../../../../shared/remote-runtime/host-catalog/runtime-client-target'
import { translate } from '@/i18n/i18n'
import { createLocalizedCatalog } from '@/i18n/localized-catalog'
import { AgentIcon } from '@/components/agent/icons/AgentIcon'
import type { SettingsSearchEntry } from './search/settings-search'
import type { AccountsPanePaused } from './accounts/accounts-pane-types'
import type { useProviderSummaryUsage } from './accounts/use-provider-summary-usage'
import type { ProviderAccountsIcon } from './ProviderAccountsSection'
import { ManagedDataAccountsSection } from './accounts/providers/ManagedDataAccountsSection'
import { AntigravityAccountsSection } from './accounts/providers/AntigravityAccountsSection'
import { getAccountsAntigravitySearchEntries } from './accounts/accounts-search'
import {
  getAccountsDevinManagedSearchEntries,
  getAccountsMuseManagedSearchEntries,
  getAccountsOpenCodeManagedSearchEntries
} from './accounts/accounts-managed-data-search'

/** Everything a non-metered section needs; the pane builds it once beside the metered context. */
export type AccountProviderSectionContext = {
  accountOwner: RuntimeClientTarget
  accountOwnerKey: string
  accountOwnerPlatform: NodeJS.Platform | null
  accountRuntime: { runtime: 'host' | 'wsl'; wslDistro?: string | null }
  accountRuntimeSentenceLabel: string
  /** False while this host reports no account order, so no switch can be made for it. */
  accountSwitchingEnabled: boolean
  /** Off on a host that cannot reorder its own accounts yet. */
  reorderEnabled: boolean
  /** Absent where the host reports no automatic switching, which hides the pause control. */
  pausedAccounts?: AccountsPanePaused
  /** Per-account usage readings and the header meter for Antigravity. */
  antigravity?: ReturnType<typeof useProviderSummaryUsage>['antigravity']
  /** Host label for account rename copy, or null on this computer. */
  renameHostLabel?: string | null
}

/**
 * Providers that own a section in AI Provider Accounts without a usage meter: the
 * section manages accounts on the host rather than reporting a quota. They render
 * through the same switch-owning `ProviderAccountsSection` as the metered catalog,
 * so a provider cannot reach this pane without an off switch.
 *
 * Their switch copy cannot borrow the metered one: there is no usage query to stop,
 * and the OpenCode Go meter reads the managed OpenCode profiles, so "never reads"
 * would be false. Off means this page stops loading the provider's accounts.
 */
export type AccountProviderSectionEntry = {
  id: AccountProviderId
  /** The provider's display name; also the off notice's subject and the switch label. */
  title: string
  /** Per target, because what chats and the CLI share differs between a host and a WSL distro. */
  description: string | ((context: AccountProviderSectionContext) => string)
  Icon: ProviderAccountsIcon
  searchEntries: () => SettingsSearchEntry[]
  switchLabel: string
  switchHint: string
  offNotice: string
  /** True when the body renders its own AccountProvider header row. */
  selfHeaded?: boolean
  renderBody: (context: AccountProviderSectionContext) => ReactNode
}

function switchCopy(
  title: string
): Pick<AccountProviderSectionEntry, 'switchLabel' | 'switchHint' | 'offNotice'> {
  return {
    switchLabel: translate(
      'auto.components.settings.ProviderAccountsSection.accountSwitchLabel',
      'Show {{value0}} accounts in Settings',
      { value0: title }
    ),
    switchHint: translate(
      'auto.components.settings.ProviderAccountsSection.accountSwitchHint',
      'When off, Orca does not load {{value0}} accounts on this page. Agents and saved accounts are unaffected.',
      { value0: title }
    ),
    offNotice: translate(
      'auto.components.settings.ProviderAccountsSection.accountOffNotice',
      '{{value0}} is off. Orca does not load its accounts on this page. Turn it on to manage it or sign in.',
      { value0: title }
    )
  }
}

const OpenCodeIcon: ProviderAccountsIcon = ({ size }) => <AgentIcon agent="opencode" size={size} />
const DevinIcon: ProviderAccountsIcon = ({ size }) => <AgentIcon agent="devin" size={size} />
const MuseIcon: ProviderAccountsIcon = ({ size }) => <AgentIcon agent="muse" size={size} />
const AntigravityIcon: ProviderAccountsIcon = ({ size }) => (
  <AgentIcon agent="antigravity" size={size} />
)

export const getAccountProviderSections = createLocalizedCatalog(
  (): AccountProviderSectionEntry[] => {
    const openCodeTitle = translate('auto.lib.agent.catalog.e7a4ca5103', 'OpenCode')
    const devinTitle = translate('auto.lib.agent.catalog.fc80296033', 'Devin')
    const museTitle = translate('auto.lib.agent.catalog.muse_label', 'Muse')
    const antigravityTitle = translate('accounts.antigravity.title', 'Antigravity')
    const managedDescription = translate(
      'accounts.managedData.description',
      'Add accounts by running this command in a terminal on the Orca host. Selection applies to new explicit agent launches on that host; direct SSH relay and Windows-hosted WSL launches use their own credentials.'
    )
    return [
      {
        id: 'opencode',
        title: openCodeTitle,
        description: managedDescription,
        Icon: OpenCodeIcon,
        searchEntries: getAccountsOpenCodeManagedSearchEntries,
        selfHeaded: true,
        ...switchCopy(openCodeTitle),
        // The key remounts the body on an account-scope change, so one host's roster
        // cannot leak into another's.
        renderBody: ({ accountOwner, accountOwnerKey, pausedAccounts }) => (
          <ManagedDataAccountsSection
            key={`opencode:${accountOwnerKey}`}
            provider="opencode"
            target={accountOwner}
            {...(pausedAccounts ? { pausedAccounts } : {})}
          />
        )
      },
      {
        id: 'devin',
        title: devinTitle,
        description: managedDescription,
        Icon: DevinIcon,
        searchEntries: getAccountsDevinManagedSearchEntries,
        selfHeaded: true,
        ...switchCopy(devinTitle),
        renderBody: ({ accountOwner, accountOwnerKey, pausedAccounts }) => (
          <ManagedDataAccountsSection
            key={`devin:${accountOwnerKey}`}
            provider="devin"
            target={accountOwner}
            {...(pausedAccounts ? { pausedAccounts } : {})}
          />
        )
      },
      {
        id: 'muse',
        title: museTitle,
        description: managedDescription,
        Icon: MuseIcon,
        searchEntries: getAccountsMuseManagedSearchEntries,
        selfHeaded: true,
        ...switchCopy(museTitle),
        renderBody: ({ accountOwner, accountOwnerKey, pausedAccounts }) => (
          <ManagedDataAccountsSection
            key={`muse:${accountOwnerKey}`}
            provider="muse"
            target={accountOwner}
            {...(pausedAccounts ? { pausedAccounts } : {})}
          />
        )
      },
      {
        id: 'antigravity',
        title: antigravityTitle,
        description: ({ accountOwnerPlatform, accountRuntime }) => {
          // Chats run on the host itself, never in a WSL distro.
          const chats = accountRuntime.runtime !== 'wsl'
          if (accountOwnerPlatform === 'win32' && accountRuntime.runtime === 'host') {
            return translate(
              'accounts.antigravity.descriptionWindows',
              "Chats and agy in the terminal share agy's Google accounts. Switching applies to the host default agy credential. Chats can sign in with a Gemini API key or gcloud instead."
            )
          }
          return chats
            ? translate(
                'accounts.antigravity.description',
                "Chats and agy in the terminal share agy's Google accounts. Chats can sign in with a Gemini API key or gcloud instead."
              )
            : translate(
                'accounts.antigravity.terminalDescription',
                "Uses agy's own saved accounts. Switching applies to new agy sessions."
              )
        },
        Icon: AntigravityIcon,
        searchEntries: getAccountsAntigravitySearchEntries,
        selfHeaded: true,
        ...switchCopy(antigravityTitle),
        renderBody: ({
          accountOwner,
          accountOwnerKey,
          accountOwnerPlatform,
          accountRuntime,
          accountRuntimeSentenceLabel,
          accountSwitchingEnabled,
          reorderEnabled,
          pausedAccounts,
          antigravity,
          renameHostLabel
        }) => (
          <AntigravityAccountsSection
            key={`antigravity:${accountOwnerKey}:${accountRuntime.runtime}:${accountRuntime.wslDistro ?? ''}`}
            owner={accountOwner}
            accountSwitchingEnabled={accountSwitchingEnabled}
            reorderEnabled={reorderEnabled}
            // Why: the pause control is a host-level setting, so the row cannot read it itself.
            {...(pausedAccounts ? { pausedAccounts } : {})}
            target={{ runtime: accountRuntime.runtime, wslDistro: accountRuntime.wslDistro }}
            label={accountRuntimeSentenceLabel}
            {...antigravity}
            renameHostLabel={renameHostLabel ?? null}
            ownerPlatform={accountOwnerPlatform}
          />
        )
      }
    ]
  }
)

import type { ReactElement } from 'react'
import type { DisableableProviderId } from '../../../../../shared/usage-provider-enablement'
import type {
  ProviderAccountsSectionContext,
  ProviderAccountsSectionEntry
} from '../provider-accounts-sections'
import type {
  AccountProviderSectionContext,
  AccountProviderSectionEntry
} from '../account-provider-sections'
import { ProviderAccountsSection } from '../ProviderAccountsSection'
import { SettingsSectionStack } from '../section-layout/SettingsSectionStack'

/** A pane section that belongs to no provider, so there is nothing to switch off. */
export type AccountsPaneSwitchlessSectionId = 'location' | 'automatic-switching'

/**
 * Every section in AI Provider Accounts that is not a provider names why it has no
 * off switch. Adding one is a reviewed diff here rather than a hand-written entry
 * beside the switch-owning render path, which is how OpenCode, Devin and Antigravity
 * shipped with no off switch (#512).
 */
export const ACCOUNTS_PANE_SWITCHLESS_SECTIONS: Readonly<
  Record<AccountsPaneSwitchlessSectionId, string>
> = {
  location:
    'Chooses which computer Orca reads provider accounts on. It belongs to no provider, so there is no provider to switch off.',
  'automatic-switching':
    'Configures when Orca switches accounts on its own across every provider. It belongs to none of them, so each provider keeps its own switch.'
}

export type AccountsPaneSectionDescriptor =
  | { kind: 'provider'; id: DisableableProviderId; node: ReactElement }
  | {
      kind: 'switchless'
      id: AccountsPaneSwitchlessSectionId
      whyNoSwitch: string
      node: ReactElement
    }

export type AccountsPaneSectionsInput = {
  /** Account-only providers whose section matched the search, in catalog order. */
  accountSections: readonly AccountProviderSectionEntry[]
  /** Metered providers whose section matched the search, in catalog order. */
  meteredSections: readonly ProviderAccountsSectionEntry[]
  accountContext: AccountProviderSectionContext
  providerContext: ProviderAccountsSectionContext
  disabledProviders: readonly DisableableProviderId[]
  onProviderEnabledChange: (providerId: DisableableProviderId, enabled: boolean) => void
  /** Null when this host keeps accounts in one place, or the search hides it. */
  locationSection: ReactElement | null
  /** Null when automatic switching is off, or the search hides it. */
  automaticSwitchingSection?: ReactElement | null
}

/**
 * The pane's whole section list, and the only place that constructs a provider
 * section: every entry here is a `ProviderAccountsSection` with an off switch, so a
 * provider cannot reach the pane without one. The guard test walks these descriptors.
 */
export function buildAccountsPaneSections(
  input: AccountsPaneSectionsInput
): AccountsPaneSectionDescriptor[] {
  const {
    accountSections,
    meteredSections,
    accountContext,
    providerContext,
    disabledProviders,
    onProviderEnabledChange,
    locationSection,
    automaticSwitchingSection
  } = input
  const descriptors: AccountsPaneSectionDescriptor[] = []
  const switchlessSections: readonly [AccountsPaneSwitchlessSectionId, ReactElement | null][] = [
    ['location', locationSection],
    ['automatic-switching', automaticSwitchingSection ?? null]
  ]
  for (const [id, section] of switchlessSections) {
    if (!section) {
      continue
    }
    descriptors.push({
      kind: 'switchless',
      id,
      whyNoSwitch: ACCOUNTS_PANE_SWITCHLESS_SECTIONS[id],
      node: (
        <div key={`accounts-switchless-${id}`} data-accounts-switchless-section={id}>
          {section}
        </div>
      )
    })
  }
  for (const entry of accountSections) {
    descriptors.push({
      kind: 'provider',
      id: entry.id,
      node: (
        <ProviderAccountsSection
          key={entry.id}
          providerId={entry.id}
          title={entry.title}
          description={
            typeof entry.description === 'function'
              ? entry.description(accountContext)
              : entry.description
          }
          Icon={entry.Icon}
          switchLabel={entry.switchLabel}
          switchHint={entry.switchHint}
          offNotice={entry.offNotice}
          enabled={!disabledProviders.includes(entry.id)}
          onEnabledChange={(enabled) => onProviderEnabledChange(entry.id, enabled)}
          selfHeaded={entry.selfHeaded ?? false}
        >
          {entry.renderBody(accountContext)}
        </ProviderAccountsSection>
      )
    })
  }
  for (const provider of meteredSections) {
    descriptors.push({
      kind: 'provider',
      id: provider.id,
      node: (
        <ProviderAccountsSection
          key={provider.id}
          providerId={provider.id}
          title={provider.title}
          description={
            typeof provider.description === 'function'
              ? provider.description(providerContext)
              : provider.description
          }
          Icon={provider.Icon}
          headerAction={provider.headerAction?.(providerContext)}
          enabled={!disabledProviders.includes(provider.id)}
          onEnabledChange={(enabled) => onProviderEnabledChange(provider.id, enabled)}
          selfHeaded={
            typeof provider.selfHeaded === 'function'
              ? provider.selfHeaded(providerContext)
              : (provider.selfHeaded ?? false)
          }
        >
          {provider.renderBody?.(providerContext)}
        </ProviderAccountsSection>
      )
    })
  }
  return descriptors
}

/** Units on a WSL host, one per computer, and then every provider, each behind a switch. */
export function AccountsPaneSections(input: AccountsPaneSectionsInput): ReactElement {
  return (
    <SettingsSectionStack
      sections={buildAccountsPaneSections(input).map((descriptor) => descriptor.node)}
    />
  )
}

// @vitest-environment happy-dom

import React from 'react'
import { cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getDefaultSettings } from '../../../../../shared/orca-profiles/constants'
import {
  ACCOUNT_PROVIDER_IDS,
  DISABLEABLE_PROVIDER_IDS,
  type DisableableProviderId
} from '../../../../../shared/usage-provider-enablement'
import { useAppStore } from '../../../store'
import { TooltipProvider } from '../../ui/tooltip'
import { LOCAL_SETTINGS_HOST_SCOPE } from '@/runtime/hosts/selection/settings-host-scope'
import { AccountsPane } from './AccountsPane'
import {
  ACCOUNTS_PANE_SWITCHLESS_SECTIONS,
  buildAccountsPaneSections,
  type AccountsPaneSectionsInput
} from './AccountsPaneSections'
import { getAccountProviderSections } from '../account-provider-sections'
import { getProviderAccountsSections } from '../provider-accounts-sections'
import type { ProviderAccountsSectionContext } from '../provider-accounts-sections'
import { ProviderAccountsSection } from '../ProviderAccountsSection'

const emptyAccountsState = {
  accounts: [],
  activeAccountId: null,
  activeAccountIdsByRuntime: { host: null, wsl: {} }
}

const mocks = vi.hoisted(() => ({ callRuntimeRpc: vi.fn() }))

vi.mock('@/runtime/rpc/calls/runtime-rpc-call', () => ({
  callRuntimeRpc: mocks.callRuntimeRpc
}))

function installWindowApi(): void {
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      claudeAccounts: { list: () => Promise.resolve(emptyAccountsState) },
      codexAccounts: {
        list: () => Promise.resolve(emptyAccountsState),
        getPendingLoginUrl: () => Promise.resolve(null),
        onPendingLoginUrlChanged: () => () => {}
      },
      codexConfigSync: {
        status: () =>
          Promise.resolve({ state: 'synced', reason: null, systemConfigPath: '/tmp/config.toml' })
      },
      // The pane reads these four credential statuses from its own hooks, not from a section.
      deepseekCredentials: { getStatus: () => Promise.resolve({ configured: false }) },
      deepinfraCredentials: { getStatus: () => Promise.resolve({ configured: false }) },
      fireworksCredentials: { getStatus: () => Promise.resolve({ configured: false }) },
      copilotCredentials: { getStatus: () => Promise.resolve({ configured: false }) },
      ui: { writeClipboardText: () => Promise.resolve(undefined) }
    }
  })
}

function renderPane(disabled: readonly DisableableProviderId[], wsl: boolean): void {
  render(
    <TooltipProvider>
      <AccountsPane
        settings={{ ...getDefaultSettings('/tmp'), disabledUsageProviders: [...disabled] }}
        updateSettings={vi.fn()}
        updateSettingsOrThrow={vi.fn()}
        hostScope={LOCAL_SETTINGS_HOST_SCOPE}
        {...(wsl ? { wslSupportedPlatform: true, wslAvailable: true, wslDistros: ['Ubuntu'] } : {})}
      />
    </TooltipProvider>
  )
}

function nodeProps(node: React.ReactElement): Record<string, unknown> {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: React stores element props as a plain object; the guard reads known keys.
  return node.props as Record<string, unknown>
}

/** Context values only have to satisfy the shape; the builder creates elements, it does not render them. */
function sectionsInput(
  overrides: Partial<AccountsPaneSectionsInput> = {}
): AccountsPaneSectionsInput {
  return {
    accountSections: getAccountProviderSections(),
    meteredSections: [],
    accountContext: {
      accountOwner: { kind: 'local' },
      accountOwnerKey: 'local',
      accountOwnerPlatform: null,
      accountRuntime: { runtime: 'host', wslDistro: null },
      accountRuntimeSentenceLabel: 'this device',
      accountSwitchingEnabled: true,
      reorderEnabled: true
    },
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: meteredSections is empty here, so no builder path reads this context.
    providerContext: {} as ProviderAccountsSectionContext,
    disabledProviders: [],
    onProviderEnabledChange: vi.fn(),
    locationSection: null,
    ...overrides
  }
}

describe('buildAccountsPaneSections', () => {
  it('renders every account-only provider through the switch-owning section', () => {
    const descriptors = buildAccountsPaneSections(sectionsInput())
    const providerDescriptors = descriptors.filter((descriptor) => descriptor.kind === 'provider')

    expect(providerDescriptors.map((descriptor) => descriptor.id)).toEqual([
      ...ACCOUNT_PROVIDER_IDS
    ])
    for (const descriptor of providerDescriptors) {
      // Why: the switch, not the header, is the contract — a section without one is
      // reachable while off, and the body keeps reading the host.
      expect(descriptor.node.type).toBe(ProviderAccountsSection)
      expect(typeof nodeProps(descriptor.node).enabled).toBe('boolean')
      expect(typeof nodeProps(descriptor.node).onEnabledChange).toBe('function')
    }
  })

  it('binds each switch to the persisted disabled set it was given', () => {
    const descriptors = buildAccountsPaneSections(
      sectionsInput({ disabledProviders: ['antigravity'] })
    )
    const enabledById = new Map(
      descriptors
        .filter((descriptor) => descriptor.kind === 'provider')
        .map((descriptor) => [descriptor.id, nodeProps(descriptor.node).enabled])
    )

    expect(enabledById.get('antigravity')).toBe(false)
    expect(enabledById.get('opencode')).toBe(true)
    expect(enabledById.get('devin')).toBe(true)
  })

  it('names a reason for every section that has no switch', () => {
    const descriptors = buildAccountsPaneSections(
      sectionsInput({ locationSection: React.createElement('div', null, 'location') })
    )
    const switchless = descriptors.filter((descriptor) => descriptor.kind === 'switchless')

    expect(switchless.map((descriptor) => descriptor.id)).toEqual(['location'])
    for (const descriptor of switchless) {
      expect(descriptor.whyNoSwitch.trim().length).toBeGreaterThan(0)
      expect(ACCOUNTS_PANE_SWITCHLESS_SECTIONS[descriptor.id]).toBe(descriptor.whyNoSwitch)
      expect(nodeProps(descriptor.node)['data-accounts-switchless-section']).toBe(descriptor.id)
    }
  })

  it('covers the whole disableable set across both catalogs', () => {
    // Why here and not only in the metered catalog test: a provider left out of both
    // catalogs is exactly the gap this issue closes.
    const ids = [...getProviderAccountsSections(), ...getAccountProviderSections()].map(
      (provider) => provider.id
    )

    expect([...new Set(ids)].sort()).toEqual([...DISABLEABLE_PROVIDER_IDS].sort())
  })
})

describe('AccountsPane sections', () => {
  beforeEach(() => {
    installWindowApi()
    useAppStore.setState({ settingsSearchQuery: '', runtimeEnvironments: [] })
  })

  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
  })

  it('puts every provider behind its own switch and nothing else in the pane', async () => {
    renderPane(DISABLEABLE_PROVIDER_IDS, true)
    await waitFor(() => expect(document.querySelector('[data-settings-group]')).not.toBeNull())

    const switchIds = Array.from(document.querySelectorAll('[id^="usage-provider-enabled-"]')).map(
      (control) => control.id.replace('usage-provider-enabled-', '')
    )
    expect(switchIds.sort()).toEqual([...DISABLEABLE_PROVIDER_IDS].sort())

    // Why every section, not just the stack's children: a provider written by hand beside
    // the builder is how OpenCode, Devin and Antigravity shipped with no switch (#512).
    const sections = Array.from(document.querySelectorAll('section'))
    expect(sections.length).toBeGreaterThan(0)
    for (const section of sections) {
      // The directory's own wrapper group holds the provider stack; it is layout, not a pane section.
      if (section.querySelector('section[id^="accounts-"]')) {
        continue
      }
      const switchedProviderWrapper = section
        .closest('section[id^="accounts-"]')
        ?.querySelector('[id^="usage-provider-enabled-"]')
      expect(
        section.querySelector('[id^="usage-provider-enabled-"]') !== null ||
          switchedProviderWrapper != null ||
          section.closest('[data-accounts-switchless-section]') !== null
      ).toBe(true)
    }

    // The account-location section is the one switchless section, and it names why.
    const switchlessId = document
      .querySelector('[data-accounts-switchless-section]')
      ?.getAttribute('data-accounts-switchless-section')
    const declaredReason = Object.entries(ACCOUNTS_PANE_SWITCHLESS_SECTIONS).find(
      ([id]) => id === switchlessId
    )?.[1]
    expect(declaredReason?.trim().length).toBeGreaterThan(0)
  })

  it('leaves nothing in the section stack outside a switch or a named exemption', async () => {
    renderPane(DISABLEABLE_PROVIDER_IDS, true)
    await waitFor(() => expect(document.querySelector('section[id^="accounts-"]')).not.toBeNull())

    // A hand-written entry rooted in a plain element carries no <section>, so the rule
    // above cannot see it; this one walks the stack itself.
    const firstProviderSection = document.querySelector('section[id^="accounts-"]')
    const stack = firstProviderSection?.parentElement
    expect(stack).not.toBeNull()
    expect(stack?.parentElement?.children.length).toBe(1)
    const children = Array.from(stack?.children ?? [])
    expect(children.length).toBeGreaterThan(0)
    for (const child of children) {
      if (child.hasAttribute('data-accounts-directory-control')) {
        continue
      }
      const switchlessId = child.getAttribute('data-accounts-switchless-section')
      const declared = Object.keys(ACCOUNTS_PANE_SWITCHLESS_SECTIONS).includes(switchlessId ?? '')
      expect(child.querySelector('[id^="usage-provider-enabled-"]') !== null || declared).toBe(true)
    }
  })

  it('asks for no switched-off provider when its sibling is on', async () => {
    mocks.callRuntimeRpc.mockResolvedValue({ devin: { accounts: [], activeAccountId: null } })
    renderPane(
      DISABLEABLE_PROVIDER_IDS.filter((providerId) => providerId !== 'devin'),
      false
    )

    await waitFor(() => expect(mocks.callRuntimeRpc).toHaveBeenCalled())
    // One request, for the only provider on: the off one's store is never listed.
    expect(mocks.callRuntimeRpc.mock.calls.map((call) => call[2])).toEqual([{ provider: 'devin' }])
  })

  it('mounts no provider body while every provider is off', async () => {
    renderPane(DISABLEABLE_PROVIDER_IDS, false)
    await waitFor(() => expect(document.querySelector('section[id^="accounts-"]')).not.toBeNull())

    // Why: the account-only sections' only job is the host read, so an off provider
    // must not reach the profile store or the agy sign-in controls at all.
    for (const provider of ['opencode', 'devin', 'antigravity'] as const) {
      const section = document.getElementById(`accounts-${provider}`)
      expect(section).not.toBeNull()
      expect(section?.querySelector('[data-settings-group]')).toBeNull()
      expect(section?.querySelector('[data-accounts-switchless-section]')).toBeNull()
      expect(section?.textContent).toContain('is off')
    }
  })
})

import { defineFixture } from '../../component-fixtures/component-fixture'
import type { DisableableProviderId } from '../../../../shared/usage-provider-enablement'
import { useAppStoreKey } from '../../store/use-app-store-keys'
import { AccountsPane } from './accounts/AccountsPane'
import { LOCAL_SETTINGS_HOST_SCOPE } from '@/runtime/hosts/selection/settings-host-scope'

// Why: every provider's header, switch and off state in one frame — the thing that
// goes wrong when a new provider is added to the pane.
function FixtureAccountsPane({
  disabled
}: {
  disabled: DisableableProviderId[]
}): React.JSX.Element | null {
  const settings = useAppStoreKey('settings')
  if (!settings) {
    return null
  }
  return (
    <div className="bg-background p-6 text-foreground">
      <AccountsPane
        settings={{ ...settings, disabledUsageProviders: disabled }}
        updateSettings={() => undefined}
        updateSettingsOrThrow={() => undefined}
        hostScope={LOCAL_SETTINGS_HOST_SCOPE}
      />
    </div>
  )
}

export const everyProviderEnabled = defineFixture({
  width: 820,
  render: () => <FixtureAccountsPane disabled={[]} />
})

export const threeProvidersSwitchedOff = defineFixture({
  width: 820,
  render: () => <FixtureAccountsPane disabled={['claude', 'cursor', 'zcode']} />
})

// Why: the account-only providers have no meter, so their off state is the one a new
// session checks first — no body, no host read, and the notice says how to turn it back on.
export const accountProvidersSwitchedOff = defineFixture({
  width: 820,
  render: () => <FixtureAccountsPane disabled={['opencode', 'devin', 'antigravity']} />
})

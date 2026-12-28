import { useState } from 'react'
import type { GlobalSettings } from '../../../../../shared/settings/global-settings-types'
import { SearchableSetting } from '../section-layout/SearchableSetting'
import { SettingsSwitchRow } from '../form-controls/SettingsFormControls'
import { getTerminalShellHistorySearchEntry } from './terminal-shell-history-search'
import {
  LOCAL_SETTINGS_HOST_SCOPE,
  type SettingsHostScope
} from '@/runtime/hosts/selection/settings-host-scope'
import {
  getHostSettingUnsupportedNote,
  getHostSettingUpdateFailedMessage,
  useHostSetting,
  useSettingsHostLabel
} from '../host-scope/use-host-setting'
import { appStoreActions } from '@/store/actions'
import { useTranslate } from '@/i18n/use-translate'

type TerminalShellHistorySettingProps = {
  settings: Pick<GlobalSettings, 'terminalScopeHistoryByWorktree'>
  hostScope: SettingsHostScope
}

export function TerminalShellHistorySetting({
  settings,
  hostScope
}: TerminalShellHistorySettingProps): React.JSX.Element {
  const t = useTranslate()
  const searchEntry = getTerminalShellHistorySearchEntry(t)
  const target = hostScope.target
  const available = hostScope.available && target !== null
  const host = useSettingsHostLabel(target ?? LOCAL_SETTINGS_HOST_SCOPE.target)
  const { setting, readOnly, update } = useHostSetting({
    owner: target ?? LOCAL_SETTINGS_HOST_SCOPE.target,
    available,
    settingKey: 'terminalScopeHistoryByWorktree',
    localSettings: settings,
    updateLocalSettings: appStoreActions.updateSettingsOrThrow,
    updateFailedMessage: getHostSettingUpdateFailedMessage(host, t)
  })
  const [pendingChecked, setPendingChecked] = useState<boolean | null>(null)
  const description =
    setting.state === 'error' || !available
      ? t('components.settings.hostScope.loadFailed', 'Could not load settings for this host.')
      : setting.state === 'unsupported' || readOnly
        ? getHostSettingUnsupportedNote(host, t)
        : searchEntry.description

  return (
    <SearchableSetting {...searchEntry}>
      <SettingsSwitchRow
        label={searchEntry.title}
        description={description}
        checked={pendingChecked ?? (setting.state === 'ready' && setting.value)}
        disabled={!available || setting.state !== 'ready' || readOnly || pendingChecked !== null}
        onChange={(checked) => {
          setPendingChecked(checked)
          void update(checked).finally(() => setPendingChecked(null))
        }}
      />
    </SearchableSetting>
  )
}

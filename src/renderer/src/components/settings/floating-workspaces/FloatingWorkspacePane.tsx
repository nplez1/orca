import { useEffect, useId, useState } from 'react'
import { FolderOpen, FolderSearch } from 'lucide-react'
import { toast } from 'sonner'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../../shared/execution-host/execution-host'
import { floatingWorkspaceUnavailableReason } from '@/components/floating-terminal/workspace/floating-workspace-availability'
import type { GlobalSettings } from '../../../../../shared/settings/global-settings-types'
import type { FloatingTerminalTriggerLocation } from '../../../../../shared/ui-chrome/ui-chrome-types'
import { Button } from '../../ui/button'
import { Input } from '../../ui/input'
import { SearchableSetting } from '../section-layout/SearchableSetting'
import {
  SettingsRow,
  SettingsSegmentedControl,
  SettingsSwitchRow
} from '../form-controls/SettingsFormControls'
import { getFloatingWorkspaceSearchEntries } from './floating-workspace-search'
import { matchesSettingsSearch } from '../search/settings-search'
import { useAppStore } from '../../../store/index'
import { useAppStoreKey } from '@/store/use-app-store-keys'
import { useTranslate } from '@/i18n/use-translate'
import { getRendererAppPlatform } from '@/app-shell/platform/renderer-app-platform'
import { translate } from '@/i18n/i18n'
import { isWebClientLocation } from '@/app-shell/platform/web-client-location'
import { SettingsGroup } from '../section-layout/SettingsGroup'

type FloatingWorkspacePaneProps = {
  settings: Pick<
    GlobalSettings,
    'floatingTerminalCwd' | 'floatingTerminalEnabled' | 'floatingTerminalTriggerLocation'
  >
  updateSettings: (updates: Partial<GlobalSettings>) => void
}

// Why: the settings panes share one reveal label, so the platform copy keeps one translation each.
function getRevealDirectoryLabel(platform: NodeJS.Platform): string {
  if (platform === 'darwin') {
    return translate('auto.components.settings.CliSection.6f894ef9c2', 'Show in Finder')
  }
  if (platform === 'win32') {
    return translate('auto.components.settings.CliSection.cbe55e4d48', 'Show in Explorer')
  }
  return translate('auto.components.settings.CliSection.9fd4023db0', 'Show in File Manager')
}

export function FloatingWorkspacePane({
  settings,
  updateSettings
}: FloatingWorkspacePaneProps): React.JSX.Element | null {
  const t = useTranslate()
  const searchQuery = useAppStoreKey('settingsSearchQuery')
  const includeBrowser = !isWebClientLocation()
  // Pass the component's translator so a language change re-renders the reason.
  const unavailableReason = floatingWorkspaceUnavailableReason(t)
  const [resolvedFloatingWorkspacePath, setResolvedFloatingWorkspacePath] = useState('')
  const directoryInputId = useId()

  useEffect(() => {
    let cancelled = false
    void window.api.app
      .getFloatingTerminalCwd({
        path: settings.floatingTerminalCwd
      })
      .then((path) => {
        if (!cancelled) {
          setResolvedFloatingWorkspacePath(path)
        }
      })
      .catch(() => {
        if (!cancelled) {
          setResolvedFloatingWorkspacePath('')
        }
      })
    return () => {
      cancelled = true
    }
  }, [settings.floatingTerminalCwd])

  const pickFloatingWorkspaceDirectory = async (): Promise<void> => {
    const path = await window.api.app.pickFloatingWorkspaceDirectory()
    if (!path) {
      return
    }
    useAppStore.getState().recordFeatureInteraction('floating-workspace')
    updateSettings({ floatingTerminalCwd: path })
  }

  const revealDirectoryLabel = getRevealDirectoryLabel(getRendererAppPlatform())

  const revealFloatingWorkspaceDirectory = async (): Promise<void> => {
    if (!resolvedFloatingWorkspacePath) {
      return
    }
    const result = await window.api.shell.openInFileManager(
      resolvedFloatingWorkspacePath,
      LOCAL_EXECUTION_HOST_ID
    )
    if (!result.ok) {
      toast.error(
        t(
          'auto.components.settings.FloatingWorkspacePane.revealFailed',
          'Could not open the floating workspace folder.'
        )
      )
    }
  }

  const searchEntries = getFloatingWorkspaceSearchEntries({ includeBrowser })
  if (!matchesSettingsSearch(searchQuery, searchEntries)) {
    return null
  }

  return (
    <SettingsGroup>
      <SearchableSetting
        title={t('auto.components.settings.FloatingWorkspacePane.2374e81dd8', 'Floating workspace')}
        description={t(
          'auto.components.settings.FloatingWorkspacePane.37df688d6f',
          'Enable the floating workspace and choose where new tabs start.'
        )}
        keywords={searchEntries[0]?.keywords}
        className="divide-y divide-border"
      >
        <SettingsSwitchRow
          label={t(
            'auto.components.settings.FloatingWorkspacePane.172d1d75c3',
            'Enable floating workspace'
          )}
          description={
            unavailableReason ??
            t(
              'auto.components.settings.FloatingWorkspacePane.41eb95f7f0',
              'Shows the floating workspace button and panel.'
            )
          }
          disabled={unavailableReason !== null}
          checked={settings.floatingTerminalEnabled}
          onChange={() => {
            if (!settings.floatingTerminalEnabled) {
              useAppStore.getState().recordFeatureInteraction('floating-workspace')
            } else {
              useAppStore.getState().recordFeatureInteraction('floating-workspace-hidden')
            }
            updateSettings({
              floatingTerminalEnabled: !settings.floatingTerminalEnabled
            })
          }}
        />

        <SettingsRow
          alignTop
          htmlFor={directoryInputId}
          label={t(
            'auto.components.settings.FloatingWorkspacePane.7cedc178d6',
            'Terminal directory'
          )}
          description={t(
            'auto.components.settings.FloatingWorkspacePane.81afb79785',
            'New floating terminals and agents start here. Floating markdown notes always live in the floating-workspace folder, next to its AGENTS.md instructions.'
          )}
          control={
            <div className="flex w-72 max-w-full gap-2">
              <Input
                id={directoryInputId}
                value={resolvedFloatingWorkspacePath}
                readOnly
                className="min-w-0 flex-1"
              />
              <Button
                type="button"
                variant="outline"
                size="icon"
                aria-label={revealDirectoryLabel}
                disabled={!resolvedFloatingWorkspacePath}
                onClick={() => void revealFloatingWorkspaceDirectory()}
              >
                <FolderSearch className="size-4" />
              </Button>
              <Button
                type="button"
                variant="outline"
                size="icon"
                aria-label={t(
                  'auto.components.settings.FloatingWorkspacePane.505001823e',
                  'Choose floating workspace directory'
                )}
                onClick={() => void pickFloatingWorkspaceDirectory()}
              >
                <FolderOpen className="size-4" />
              </Button>
            </div>
          }
        />

        <SettingsRow
          label={t(
            'auto.components.settings.FloatingWorkspacePane.b9c2a85346',
            'Toggle button location'
          )}
          description={t(
            'auto.components.settings.FloatingWorkspacePane.3c900e26e5',
            'The keyboard shortcut works regardless of where the toggle is shown.'
          )}
          control={
            <SettingsSegmentedControl<FloatingTerminalTriggerLocation>
              ariaLabel={t(
                'auto.components.settings.FloatingWorkspacePane.b9c2a85346',
                'Toggle button location'
              )}
              value={settings.floatingTerminalTriggerLocation ?? 'floating-button'}
              onChange={(floatingTerminalTriggerLocation) => {
                updateSettings({ floatingTerminalTriggerLocation })
                useAppStore.getState().recordFeatureInteraction('floating-workspace')
              }}
              options={[
                {
                  value: 'floating-button',
                  label: t(
                    'auto.components.settings.FloatingWorkspacePane.73ac917638',
                    'Floating button'
                  )
                },
                {
                  value: 'status-bar',
                  label: t(
                    'auto.components.settings.FloatingWorkspacePane.dd7eb9270a',
                    'Status bar'
                  )
                }
              ]}
            />
          }
        />
      </SearchableSetting>
    </SettingsGroup>
  )
}

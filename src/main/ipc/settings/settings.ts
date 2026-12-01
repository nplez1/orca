import { BrowserWindow, ipcMain } from 'electron'
import type { Store } from '../../persistence/loading-store/store'
import type { GlobalSettings } from '../../../shared/settings/global-settings-types'
import type { PersistedState } from '../../../shared/orca-profiles/persisted-state-types'
import { listSystemFontFamilies } from '../../window/desktop-integration/system-fonts'
import { registerSettingsImportHandlers } from './settings-import-handlers'
import { setMainUiLanguage } from '../../i18n/main-i18n'
import { rebuildAppMenu } from '../../menu/register-app-menu'
import { rebuildSystemTrayMenu } from '../../tray/system-tray'
import { trackAgentDashboardToggle, trackSettingsChanged } from '../settings-update-telemetry'
import type { AgentAwakeService } from '../../power/agent-awake-service'
import { applyAutomaticUpdatesSetting } from '../../updater/updater-service-slot'
import { readSettingsWithRuntimeEnvironmentPreference } from '../runtime-environments/catalog/runtime-environment-preference'
import { getRuntimeEnvironmentRegistryRoot } from '../runtime-environments/catalog/runtime-environment-registry-root'
import { keepMainRecordedPREntries } from '../../github/pull-requests/refresh/main-recorded-pr-entries'

const registryRoot = getRuntimeEnvironmentRegistryRoot

export function registerSettingsHandlers(
  store: Store,
  agentAwakeService?: AgentAwakeService
): void {
  registerLazySettingsImportAndAppIconHandlers(store)
  ipcMain.handle(
    'agentAwake:getStatus',
    () => agentAwakeService?.getStatus() ?? { mode: 'off', active: false }
  )
  agentAwakeService?.subscribe?.((status) => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) {
        window.webContents.send('agentAwake:changed', status)
      }
    }
  })

  store.onSettingsChanged((updates, _settings, originWebContentsId) => {
    if ('automaticUpdateMode' in updates || 'automaticUpdates' in updates) {
      applyAutomaticUpdatesSetting()
    }
    for (const window of BrowserWindow.getAllWindows()) {
      const isOrigin =
        originWebContentsId !== undefined && window.webContents.id === originWebContentsId
      if (!window.isDestroyed() && !isOrigin) {
        window.webContents.send('settings:changed', updates)
      }
    }
  })

  ipcMain.handle(
    'settings:get',
    async () => await readSettingsWithRuntimeEnvironmentPreference(store, registryRoot())
  )

  ipcMain.handle(
    'settings:update-pr-bot-author-override',
    async (event, args: { author: string; isBot: boolean }) => {
      const { applyPRBotAuthorOverride } =
        await import('../../../shared/source-control/review-comments/pr-bot-author-overrides')
      const current = store.getSettings().prBotAuthorOverrides
      const next = applyPRBotAuthorOverride(current, args.author, args.isBot)
      store.updateSettings(
        { prBotAuthorOverrides: next },
        { notifyListeners: true, originWebContentsId: event.sender.id }
      )
      return store.getSettings()
    }
  )

  // PTYs can bind before hydration; transport authority selection needs persisted settings synchronously.
  ipcMain.on('settings:get-sync', async (event) => {
    event.returnValue = await readSettingsWithRuntimeEnvironmentPreference(store, registryRoot())
  })

  ipcMain.handle('settings:set', async (event, args: Partial<GlobalSettings>) => {
    const sanitizedArgs = sanitizeRendererSettingsUpdate(args)
    // Generic settings writers cannot change the server preference owned by Advanced controls.
    delete sanitizedArgs.activeRuntimeEnvironmentId
    // Only the main-process directory picker may grant trusted floating-workspace paths.
    delete sanitizedArgs.floatingTerminalTrustedCwds
    if ('computerAwakeMode' in sanitizedArgs) {
      Object.assign(
        sanitizedArgs,
        computerAwakeSettingsForMode(
          normalizeComputerAwakeMode(
            sanitizedArgs.computerAwakeMode,
            sanitizedArgs.keepComputerAwakeWhileAgentsRun
          )
        )
      )
    } else if ('keepComputerAwakeWhileAgentsRun' in sanitizedArgs) {
      Object.assign(
        sanitizedArgs,
        computerAwakeSettingsForMode(sanitizedArgs.keepComputerAwakeWhileAgentsRun ? 'auto' : 'off')
      )
    }
    if (typeof args.floatingTerminalCwd === 'string') {
      sanitizedArgs.floatingTerminalCwd = await sanitizeFloatingWorkspaceDirectorySetting(
        store,
        args.floatingTerminalCwd
      )
    }
    sanitizeNetworkSettings(args, sanitizedArgs)
    if ('appIcon' in args) {
      sanitizedArgs.appIcon = normalizeAppIconId(args.appIcon)
    }
    if ('aiVaultSearch' in args) {
      sanitizedArgs.aiVaultSearch = resolveAiVaultSearchSettings(args)
    }
    if ('terminalCustomThemes' in args) {
      sanitizedArgs.terminalCustomThemes = normalizeTerminalCustomThemes(args.terminalCustomThemes)
    }
    if ('terminalScrollbackRows' in args) {
      sanitizedArgs.terminalScrollbackRows = normalizeDesktopTerminalScrollbackRows(
        args.terminalScrollbackRows
      )
    }
    if ('terminalLineHeight' in args) {
      sanitizedArgs.terminalLineHeight = normalizeTerminalLineHeight(args.terminalLineHeight)
    }
    if ('uiLanguage' in args) {
      sanitizedArgs.uiLanguage = normalizeUiLanguage(args.uiLanguage)
    }
    if ('mobilePairingCustomAddress' in args) {
      sanitizedArgs.mobilePairingCustomAddress = normalizeMobilePairingCustomAddress(
        args.mobilePairingCustomAddress
      )
    }
    if ('mobilePairingCustomAddresses' in args) {
      sanitizedArgs.mobilePairingCustomAddresses = normalizeMobilePairingCustomAddresses(
        args.mobilePairingCustomAddresses
      )
    }
    if (args.theme) {
      nativeTheme.themeSource = args.theme
    }
    if (
      sanitizedArgs.browserPasswordsFillRequiresReauth === false &&
      (store.getSettings().browserPasswordsFillRequiresReauth !== true ||
        !(await confirmBrowserPasswordOwner('turn off saved password fill authentication', {
          always: true
        })))
    ) {
      delete sanitizedArgs.browserPasswordsFillRequiresReauth
    }
    // No-op UI saves must not inflate settings_changed adoption telemetry.
    const before = store.getSettings()
    const updateOptions = {
      notifyListeners: true,
      originWebContentsId: event.sender.id
    }
    const result =
      'alwaysForceDeleteWorktrees' in sanitizedArgs ||
      'alwaysForceDeletePreservedBranches' in sanitizedArgs
        ? await store.updateSettingsAndFlush(sanitizedArgs, updateOptions)
        : store.updateSettings(sanitizedArgs, updateOptions)
    trackAgentDashboardToggle(sanitizedArgs, before, result)
    const proxySettingsChanged =
      ('httpProxyUrl' in sanitizedArgs && before.httpProxyUrl !== result.httpProxyUrl) ||
      ('httpProxyBypassRules' in sanitizedArgs &&
        before.httpProxyBypassRules !== result.httpProxyBypassRules)
    if (proxySettingsChanged) {
      // Start every authority before yielding so requests cannot enter between their barriers.
      const [defaultSessionResult, browserSessionsResult] = await Promise.allSettled([
        applyElectronProxySettings(result),
        applyBrowserSessionProxies(browserSessionRegistry.listProfiles(), result),
        applyProxyToElectronUpdaterSession(result)
      ])
      if (defaultSessionResult.status === 'rejected') {
        console.warn('[settings] failed to apply network proxy settings')
      }
      if (browserSessionsResult.status === 'rejected') {
        console.warn('[settings] failed to apply network proxy settings to browser sessions')
      }
    }
    if (
      'computerAwakeMode' in sanitizedArgs ||
      'keepComputerAwakeWhileAgentsRun' in sanitizedArgs
    ) {
      agentAwakeService?.setMode(
        normalizeComputerAwakeMode(result.computerAwakeMode, result.keepComputerAwakeWhileAgentsRun)
      )
    }
    await getClaudeAgentViewService().reconcile(result)
    const hookSettingChanged =
      ('agentStatusHooksEnabled' in sanitizedArgs &&
        before.agentStatusHooksEnabled !== result.agentStatusHooksEnabled) ||
      ('disabledTuiAgents' in sanitizedArgs &&
        !haveSameDisabledTuiAgents(before.disabledTuiAgents, result.disabledTuiAgents))
    if (hookSettingChanged) {
      try {
        await applyAgentStatusHooksEnabled(result.agentStatusHooksEnabled, result, {
          userInitiated: true,
          shouldHydrateShellPath: app.isPackaged,
          onInstallError: recordManagedHookInstallFailure,
          shouldContinue: (agent) => isAgentStatusHooksEnabledForAgent(store.getSettings(), agent)
        })
      } catch (error) {
        console.warn('[settings] failed to reconcile managed agent hooks:', error)
      }
    }
    if ('uiLanguage' in sanitizedArgs && before.uiLanguage !== result.uiLanguage) {
      await setMainUiLanguage(result.uiLanguage)
      rebuildAppMenu()
      rebuildSystemTrayMenu()
    }
    if (
      ('workspaceDir' in sanitizedArgs && before.workspaceDir !== result.workspaceDir) ||
      ('nestWorkspaces' in sanitizedArgs && before.nestWorkspaces !== result.nestWorkspaces) ||
      ('worktreeLayoutMode' in sanitizedArgs &&
        before.worktreeLayoutMode !== result.worktreeLayoutMode)
    ) {
      void prepareLocalWorktreeRootsForRepos(store)
      scheduleCurrentWorktreeBaseDirectoryWatcherSync()
    }
    if (APPEARANCE_MENU_KEYS.some((key) => key in sanitizedArgs)) {
      rebuildAppMenu()
    }
    if ('appIcon' in sanitizedArgs && before.appIcon !== result.appIcon) {
      const { applyAppIcon } = await import('../../window/desktop-integration/app-icon')
      applyAppIcon(result.appIcon)
    }
    if ('aiVaultSearch' in sanitizedArgs) {
      const { applySessionSearchSettingsChange } =
        await import('../../ai-vault-search/session-search-enablement')
      applySessionSearchSettingsChange(before, result)
    }

    trackSettingsChanged(sanitizedArgs, before, result)

    return store.getSettings()
  })

  ipcMain.handle(
    'settings:set-active-runtime-environment-preference',
    async (event, args: { environmentId?: unknown }): Promise<GlobalSettings> => {
      const requestedEnvironmentId = args?.environmentId
      if (requestedEnvironmentId !== null && typeof requestedEnvironmentId !== 'string') {
        throw new Error('Invalid default host for new projects')
      }
      const requestedId = requestedEnvironmentId?.trim() || null
      let environmentId: string | null = null
      if (requestedId !== null) {
        const { resolveEnvironment } =
          await import('../../../shared/remote-runtime/host-store/runtime-environment-store')
        environmentId = (await resolveEnvironment(registryRoot(), requestedId)).id
      }
      return store.updateSettings(
        { activeRuntimeEnvironmentId: environmentId },
        { notifyListeners: true, originWebContentsId: event.sender.id }
      )
    }
  )

  ipcMain.handle('settings:listFonts', async () => {
    const { listSystemFontFamilies } = await import('../../window/desktop-integration/system-fonts')
    return listSystemFontFamilies()
  })

  ipcMain.handle('cache:getGitHub', () => {
    return store.getGitHubCache()
  })

  ipcMain.handle('cache:setGitHub', (_event, args: { cache: PersistedState['githubCache'] }) => {
    store.setGitHubCache(keepMainRecordedPREntries(store, args.cache, store.getGitHubCache()))
  })
}

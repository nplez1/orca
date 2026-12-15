/* eslint-disable max-lines -- Why: upstream-owned and at its 400-line budget; the fork's provider-section registry keeps its seam here. */
import { useEffect, useMemo, useRef, useState, type SetStateAction } from 'react'
import { withManagedAccountDisplayNames } from '../../../../../shared/agent-accounts/managed-account-display-names'
import { useObservedAccountUsage } from './use-observed-account-usage'
import { useAppStore } from '../../../store/index'
import { useTranslate } from '@/i18n/use-translate'
import { isWebClientLocation } from '@/app-shell/platform/web-client-location'
import { getProviderAccountsOwnerKey } from '@/runtime/provider-accounts/observations/runtime-provider-accounts-client'
import { getAccountsLocationSearchEntries } from './accounts-search'
import { getRemoteAccountsPaneScope } from '../../provider-accounts/provider-account-scope'
import { ProviderHostScopeControl } from '../../provider-accounts/ProviderHostScopeControl'
import { matchesSettingsSearch } from '../search/settings-search'
import { providerAccountMatchesView } from '../../provider-accounts/provider-account-visibility'
import { runtimeTargetEnvironmentId } from '@/runtime/rpc/targets/runtime-client-target'
import type {
  AccountsPaneProps,
  AccountsPaneSectionModel,
  ProviderAccountAction,
  RemoveAccountTarget,
  RenameAccountTarget
} from './accounts-pane-types'
import { EMPTY_WSL_DISTROS, getSelectedAccountRuntime } from './scope/accounts-pane-runtime'
import { getRuntimeSentenceLabel } from '../../../lib/provider-accounts/account-runtime-label'
import { createAccountsPaneRunners } from './accounts-pane-account-actions'
import { renderAccountsLocationSection } from './scope/accounts-pane-location-section'
import { isSystemDefaultActive } from './scope/system-default-lanes'
import { useUsageHostSettings } from './usage/use-usage-host-settings'
import { useUsageProviderEnablement } from '../use-usage-provider-enablement'
import {
  getProviderAccountsSections,
  type ProviderAccountsSectionContext
} from '../provider-accounts-sections'
import {
  getAccountProviderSections,
  type AccountProviderSectionContext
} from '../account-provider-sections'
import { AccountsPaneSections } from './AccountsPaneSections'
import { useAccountsPaneCredentialSections } from '../accounts-pane-credential-sections'
import { renderAccountsRemovalDialogs } from './accounts-pane-removal-dialogs'
import { useAccountsPaneOrder } from './accounts-pane-order'
import { useAccountsPaneRoster } from './use-accounts-pane-roster'
import { useAccountsPaneUsageActions } from './use-accounts-pane-usage-actions'
import { useAccountsPaneCodexStatus } from './use-accounts-pane-codex-status'
import { CodexResetConfirmation } from '../../status-bar/accounts/CodexResetCredits'
import {
  AutomaticAccountSwitchingSetting,
  useAutomaticAccountSwitching
} from './providers/AutomaticAccountSwitchingSetting'

export function AccountsPane({
  settings,
  updateSettings,
  updateSettingsOrThrow,
  hostScope,
  nativeAccounts = false,
  onAccountLocationChange,
  wslSupportedPlatform = false,
  wslAvailable = false,
  wslDistros = EMPTY_WSL_DISTROS,
  wslCapabilitiesLoading = false,
  accountOwnerPlatform = null,
  wslHostDistro = null
}: AccountsPaneProps): React.JSX.Element {
  const t = useTranslate()
  const searchQuery = useAppStore((s) => s.settingsSearchQuery)
  const codexRateLimits = useAppStore((s) => s.rateLimits.codex)
  const codexRateLimitTarget = useAppStore((s) => s.rateLimits.codexTarget)
  const miniMaxRateLimits = useAppStore((s) => s.rateLimits.minimax)
  const recordFeatureInteraction = useAppStore((s) => s.recordFeatureInteraction)
  const credentialSections = useAccountsPaneCredentialSections(recordFeatureInteraction)
  const fetchSettings = useAppStore((s) => s.fetchSettings)
  const runtimeEnvironments = useAppStore((s) => s.runtimeEnvironments)
  const recordedOpenCodeSettingEditsRef = useRef<Set<'cookie' | 'workspaceId' | 'apiKey'>>(
    new Set()
  )
  const localAccountRuntime = getSelectedAccountRuntime(
    nativeAccounts ? { ...settings, localAccountRuntime: 'host' } : settings,
    wslSupportedPlatform,
    wslAvailable,
    wslDistros,
    wslCapabilitiesLoading,
    wslHostDistro,
    t
  )
  // Route all account actions to the Settings-selected owner, independent of focused host (#7973).
  const accountOwner = hostScope.target
  const isRemoteAccountScope = accountOwner.kind === 'environment'
  const scopeEnvironmentId = runtimeTargetEnvironmentId(hostScope.target)
  // Late select/remove results belong to their original owner, not the newly shown host.
  const accountOwnerKey = getProviderAccountsOwnerKey(accountOwner)
  const currentAccountOwnerKeyRef = useRef(accountOwnerKey)
  useEffect(() => {
    currentAccountOwnerKeyRef.current = accountOwnerKey
  }, [accountOwnerKey])
  const isCurrentAccountOwner = (): boolean => currentAccountOwnerKeyRef.current === accountOwnerKey
  // Keep real names separate so scope labels cannot interpolate prose fallbacks.
  const remoteServerName = isRemoteAccountScope
    ? (runtimeEnvironments.find((entry) => entry.id === scopeEnvironmentId)?.name ?? null)
    : null
  const remoteServerLabel = isRemoteAccountScope
    ? (remoteServerName ??
      t('auto.components.settings.AccountsPane.remoteServerFallback', 'the remote server'))
    : null
  const accountRuntime = isRemoteAccountScope
    ? { runtime: 'host' as const, label: remoteServerLabel ?? '' }
    : localAccountRuntime
  const accountRuntimeSentenceLabel = isRemoteAccountScope
    ? accountRuntime.label
    : getRuntimeSentenceLabel(accountRuntime)
  const localAccountRuntimeSentenceLabel = getRuntimeSentenceLabel(localAccountRuntime)
  // Reassure desktop users that remote scope did not delete local accounts (#8186); web clients cannot switch back to local accounts.
  const remoteAccountScopeNotice =
    isRemoteAccountScope && !isWebClientLocation() ? (
      <ProviderHostScopeControl
        labelPrefix={t('auto.components.settings.AccountsPane.accountScopePrefix', 'Account scope')}
        scope={getRemoteAccountsPaneScope(remoteServerName, t)}
        className="text-xs"
      />
    ) : null

  const roster = useAccountsPaneRoster(scopeEnvironmentId)
  const remoteRateLimits =
    scopeEnvironmentId && roster.ownerUsage?.environmentId === scopeEnvironmentId
      ? roster.ownerUsage.rateLimits
      : null
  const [codexAction, setCodexAction] = useState<ProviderAccountAction>('idle')
  const [claudeAction, setClaudeAction] = useState<ProviderAccountAction>('idle')
  const accountOrder = useAccountsPaneOrder(
    scopeEnvironmentId,
    settings,
    updateSettingsOrThrow,
    roster.reloadRoster,
    t
  )
  const automaticSwitching = useAutomaticAccountSwitching({
    available: accountOrder !== undefined && !wslHostDistro,
    environmentId: scopeEnvironmentId,
    settings,
    updateSettingsOrThrow
  })
  // A desktop reads Grok/Cursor from its own files; the web client gets its server's meter.
  const readsOwnerGrokCursor = !isRemoteAccountScope || isWebClientLocation()
  const shownProviderSections = getProviderAccountsSections().filter(
    (provider) =>
      matchesSettingsSearch(searchQuery, provider.searchEntries()) &&
      (readsOwnerGrokCursor || (provider.id !== 'grok' && provider.id !== 'cursor'))
  )
  const claudeSectionShown = shownProviderSections.some((provider) => provider.id === 'claude')
  const codexSectionShown = shownProviderSections.some((provider) => provider.id === 'codex')
  const { claudeAccountUsage, codexAccountUsage } = useObservedAccountUsage({
    isRemoteAccountScope,
    ownerUsage: remoteRateLimits,
    localTargetUsage: roster.localTargetUsage,
    claudeShown: claudeSectionShown,
    codexShown: codexSectionShown
  })
  // This desktop's names change with its settings, e.g. a rename in another window.
  const localNames = isRemoteAccountScope ? undefined : settings.managedAccountDisplayNames
  const codexAccounts = useMemo(
    () => withManagedAccountDisplayNames(roster.ownerCodexAccounts, localNames, 'codex'),
    [roster.ownerCodexAccounts, localNames]
  )
  const claudeAccounts = useMemo(
    () => withManagedAccountDisplayNames(roster.ownerClaudeAccounts, localNames, 'claude'),
    [roster.ownerClaudeAccounts, localNames]
  )
  // Capture runtime slots at dialog opening; roster updates could remove the slot needed for restart diffs.
  const [removeCodexTarget, setRemoveCodexTarget] = useState<RemoveAccountTarget | null>(null)
  const [removeClaudeTarget, setRemoveClaudeTarget] = useState<RemoveAccountTarget | null>(null)
  const [renameSession, setRenameSession] = useState<{
    ownerKey: string
    target: RenameAccountTarget
  } | null>(null)
  const [renamingAccountKeys, setRenamingAccountKeys] = useState<ReadonlySet<string>>(
    () => new Set()
  )
  const renameTarget = renameSession?.ownerKey === accountOwnerKey ? renameSession.target : null
  const setRenameTarget = (next: SetStateAction<RenameAccountTarget | null>): void =>
    setRenameSession((current) => {
      const active = current?.ownerKey === accountOwnerKey ? current.target : null
      const resolved = typeof next === 'function' ? next(active) : next
      return resolved ? { ownerKey: accountOwnerKey, target: resolved } : null
    })
  const accountVisibilityOptions = {
    remoteOwner: isRemoteAccountScope,
    ownerPlatform: accountOwnerPlatform
  }
  const matchesView = (account: Parameters<typeof providerAccountMatchesView>[0]) =>
    providerAccountMatchesView(account, accountRuntime, accountVisibilityOptions)
  const visibleClaudeAccounts = claudeAccounts.accounts.filter(matchesView)
  const visibleCodexAccounts = codexAccounts.accounts.filter(matchesView)
  const codexStatus = useAccountsPaneCodexStatus({
    codexAccounts,
    accountRuntime,
    isRemoteAccountScope,
    codexRateLimits,
    codexRateLimitTarget,
    codexAccountsLoaded: roster.codexAccountsLoaded
  })
  const accountRuntimeUnavailable =
    accountRuntime.runtime === 'wsl' && !wslAvailable && !wslCapabilitiesLoading

  const recordOpenCodeSettingEdit = (field: 'cookie' | 'workspaceId' | 'apiKey'): void => {
    if (!recordedOpenCodeSettingEditsRef.current.has(field)) {
      recordedOpenCodeSettingEditsRef.current.add(field)
      recordFeatureInteraction('usage-tracking')
    }
  }
  // Usage credentials belong beside the selected host’s poller.
  const usageCredentialHost = { owner: accountOwner, label: remoteServerLabel }
  const usageHostSettings = useUsageHostSettings(
    accountOwner,
    remoteServerLabel,
    settings,
    updateSettings
  )

  // One construction site: each runner reads the owner ref only when its action settles.
  const { runCodexAccountAction, runClaudeAccountAction, renameAccount } =
    createAccountsPaneRunners({
      settings,
      accountOwner,
      hostLabel: accountRuntimeSentenceLabel,
      isCurrentAccountOwner,
      accountRuntime,
      isRemoteAccountScope,
      codexAccounts,
      setCodexAccounts: roster.setCodexAccounts,
      setCodexAccountsLoaded: roster.setCodexAccountsLoaded,
      setCodexAction,
      claudeAccounts,
      setClaudeAccounts: roster.setClaudeAccounts,
      setClaudeAction,
      setRenamingAccountKeys,
      fetchSettings,
      recordFeatureInteraction
    })
  const baseModel: AccountsPaneSectionModel = {
    settings,
    accountOrder: accountOrder && {
      ...accountOrder,
      save: automaticSwitching?.enabled ? accountOrder.save : undefined
    },
    pausedAccounts: automaticSwitching?.pausedAccounts,
    accountOwner,
    updateSettings,
    updateSettingsOrThrow,
    onAccountLocationChange,
    searchQuery,
    recordFeatureInteraction,
    wslSupportedPlatform,
    wslAvailable,
    wslDistros,
    wslCapabilitiesLoading,
    localAccountRuntime,
    localAccountRuntimeSentenceLabel,
    isRemoteAccountScope,
    remoteServerName,
    remoteAccountScopeNotice,
    accountRuntime,
    accountRuntimeSentenceLabel,
    accountRuntimeUnavailable,
    accountVisibilityOptions,
    claudeAccounts,
    claudeAction,
    visibleClaudeAccounts,
    systemClaudeActive: isSystemDefaultActive(
      claudeAccounts,
      visibleClaudeAccounts,
      accountRuntime,
      accountVisibilityOptions
    ),
    setRemoveClaudeTarget,
    renameTarget,
    setRenameTarget,
    renameAccount,
    renamingAccountKeys,
    runClaudeAccountAction,
    codexAccounts,
    codexAction,
    visibleCodexAccounts,
    systemCodexActive: isSystemDefaultActive(
      codexAccounts,
      visibleCodexAccounts,
      accountRuntime,
      accountVisibilityOptions
    ),
    ...codexStatus,
    codexRateLimits,
    codexRateLimitTarget,
    claudeAccountUsage,
    codexAccountUsage,
    setRemoveCodexTarget,
    runCodexAccountAction,
    recordOpenCodeSettingEdit,
    miniMaxRateLimits,
    ...credentialSections.deepSeek,
    ...credentialSections.deepInfra,
    ...credentialSections.fireworks,
    ...credentialSections.copilot
  }
  const { usageActions, resetDialogProps } = useAccountsPaneUsageActions(baseModel, {
    wslHostDistro,
    roster
  })
  const model: AccountsPaneSectionModel = { ...baseModel, usageActions }
  const setUsageProviderEnabled = useUsageProviderEnablement({
    disabledUsageProviders: settings.disabledUsageProviders ?? [],
    updateSettings,
    recordFeatureInteraction
  })
  const disabledUsageProviders = settings.disabledUsageProviders ?? []
  const providerContext: ProviderAccountsSectionContext = {
    model,
    accountOwner,
    accountOwnerKey,
    accountOwnerPlatform,
    usageCredentialHost,
    usageHostSettings
  }
  // Why its own context: these providers have no usage meter, so their sections read account state only.
  const accountContext: AccountProviderSectionContext = {
    accountOwner,
    accountOwnerKey,
    accountOwnerPlatform,
    accountRuntime,
    accountRuntimeSentenceLabel,
    accountSwitchingEnabled: accountOrder !== undefined,
    reorderEnabled: automaticSwitching?.enabled === true,
    ...(automaticSwitching?.pausedAccounts
      ? { pausedAccounts: automaticSwitching.pausedAccounts }
      : {})
  }
  const shownAccountSections = getAccountProviderSections().filter((provider) =>
    matchesSettingsSearch(searchQuery, provider.searchEntries())
  )
  const automaticSwitchLabel = t('accounts.automaticSwitch.title', 'Switch accounts automatically')
  // Not a provider, so no registry entry owns a switch; the builder names why it has none.
  const automaticSwitchSection =
    automaticSwitching && matchesSettingsSearch(searchQuery, { title: automaticSwitchLabel }) ? (
      <AutomaticAccountSwitchingSetting
        key={`automatic-switch:${accountOwnerKey}`}
        label={automaticSwitchLabel}
        switching={automaticSwitching}
      />
    ) : null
  const locationSection =
    wslSupportedPlatform &&
    !isRemoteAccountScope &&
    !wslHostDistro &&
    matchesSettingsSearch(searchQuery, getAccountsLocationSearchEntries())
      ? renderAccountsLocationSection(model, t)
      : null

  return (
    <div className="space-y-8">
      {renderAccountsRemovalDialogs(model, removeCodexTarget, removeClaudeTarget, t)}
      <CodexResetConfirmation {...resetDialogProps} />
      <AccountsPaneSections
        accountSections={shownAccountSections}
        meteredSections={shownProviderSections}
        accountContext={accountContext}
        providerContext={providerContext}
        disabledProviders={disabledUsageProviders}
        onProviderEnabledChange={setUsageProviderEnabled}
        locationSection={locationSection}
        automaticSwitchingSection={automaticSwitchSection}
      />
    </div>
  )
}

import { useMemo } from 'react'
import { useAppStoreKey } from '@/store/use-app-store-keys'
import {
  getSettingsFocusedExecutionHostId,
  parseExecutionHostId,
  type ExecutionHostId
} from '../../../../../shared/execution-host/execution-host'
import { pickerExecutionHosts } from '../../../../../shared/execution-host/managed-orcad-execution-host'
import { useSidebarHostScopeOptions } from '../../sidebar/worktree-list/controls/use-sidebar-host-scope-options'
import {
  resolveSettingsHostScope,
  type SettingsHostScope,
  type SettingsHostScopeHost
} from '@/runtime/hosts/selection/settings-host-scope'

/** The host Settings is showing. A web client is served by one host and cannot choose another. */
export function useSettingsHostScope(args: {
  choice: ExecutionHostId | null
  isWebClient: boolean
}): { scope: SettingsHostScope; hosts: SettingsHostScopeHost[] } {
  const { hostOptions } = useSidebarHostScopeOptions()
  const settings = useAppStoreKey('settings')
  const catalogHydrated = useAppStoreKey('runtimeEnvironmentCatalogHydrated')
  // Key by IDs so status-only catalog changes cannot restart host-scoped loads.
  const savedEnvironmentIdsKey = useAppStoreKey('runtimeEnvironments', (runtimeEnvironments) =>
    runtimeEnvironments.map((environment) => environment.id).join('\n')
  )
  // The resolver needs merged-away ids too, or a seeded server id cannot find the row that stands for it.
  const hosts = useMemo(() => {
    const pickerHosts = pickerExecutionHosts(hostOptions)
    if (!catalogHydrated) {
      return pickerHosts
    }
    // A server seen only in status is not a saved host once the catalog has loaded.
    const saved = new Set(savedEnvironmentIdsKey ? savedEnvironmentIdsKey.split('\n') : [])
    return pickerHosts.filter((host) => {
      const parsed = parseExecutionHostId(host.id)
      return parsed?.kind !== 'runtime' || saved.has(parsed.environmentId)
    })
  }, [catalogHydrated, hostOptions, savedEnvironmentIdsKey])
  const scope = useMemo(
    () =>
      resolveSettingsHostScope({
        choice: args.isWebClient ? null : args.choice,
        defaultHostId: getSettingsFocusedExecutionHostId(settings),
        hosts: hostOptions,
        savedEnvironmentIds: savedEnvironmentIdsKey ? savedEnvironmentIdsKey.split('\n') : [],
        catalogHydrated
      }),
    [args.choice, args.isWebClient, catalogHydrated, hostOptions, savedEnvironmentIdsKey, settings]
  )
  return { scope, hosts }
}

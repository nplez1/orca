import { useMemo } from 'react'
import { buildExecutionHostRegistry } from '../../../shared/execution-host/execution-host-registry'
import type { ExecutionHostRegistryEntry } from '../../../shared/execution-host/execution-host-registry-entry'
import { getHostDisplayLabelOverrides } from '../../../shared/execution-host/host-setting-overrides'
import { useAppStoreKey } from '@/store/use-app-store-keys'

/**
 * The `configured-only` host registry behind every "where can this project go" surface.
 * One hook so the sidebar's Add to… menu and Settings → Available Hosts can never offer
 * different destination lists.
 */
export function useConfiguredExecutionHostOptions(): ExecutionHostRegistryEntry[] {
  const repos = useAppStoreKey('repos')
  const sshTargetLabels = useAppStoreKey('sshTargetLabels')
  const sshConnectionStates = useAppStoreKey('sshConnectionStates')
  const settings = useAppStoreKey('settings')
  const runtimeEnvironments = useAppStoreKey('runtimeEnvironments')
  const runtimeStatusByEnvironmentId = useAppStoreKey('runtimeStatusByEnvironmentId')
  const hostLabelOverrides = useMemo(() => getHostDisplayLabelOverrides(settings), [settings])

  return useMemo(
    () =>
      buildExecutionHostRegistry({
        repos,
        settings,
        hostSource: 'configured-only',
        sshTargetLabels,
        sshConnectionStates,
        runtimeEnvironments,
        runtimeStatusByEnvironmentId,
        hostLabelOverrides
      }),
    [
      repos,
      settings,
      sshTargetLabels,
      sshConnectionStates,
      runtimeEnvironments,
      runtimeStatusByEnvironmentId,
      hostLabelOverrides
    ]
  )
}

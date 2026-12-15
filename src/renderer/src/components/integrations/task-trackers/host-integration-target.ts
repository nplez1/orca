import type { Translate } from '@/i18n/use-translate'
import type { IntegrationHostWritePin } from '@/runtime/rpc/environment-revisions/runtime-environment-revision'
import type { RuntimeClientTarget } from '../../../../../shared/remote-runtime/host-catalog/runtime-client-target'
import { getLocalExecutionHostLabel } from '../../../../../shared/execution-host/execution-host'
import {
  hostAcceptsIntegrationWrite,
  type HostOwnedIntegration
} from '../../../../../shared/settings/host-owned-integrations'
import type { SettingsHostScope } from '../../settings/host-scope/settings-host-scope'
import type { HostSettingsReply } from '../../settings/host-scope/use-host-setting'

export const LOCAL_HOST_KEY = 'local'

// Referentially stable per integration so useServerSettingValue does not re-read on re-render.
export const READ_INTEGRATION_WRITES: Record<
  HostOwnedIntegration,
  (settings: HostSettingsReply) => boolean
> = {
  bitbucket: (settings) => hostAcceptsIntegrationWrite(settings, 'bitbucket'),
  linear: (settings) => hostAcceptsIntegrationWrite(settings, 'linear'),
  jira: (settings) => hostAcceptsIntegrationWrite(settings, 'jira')
}

export type PinnedCall<Arg, Result> = (
  target: RuntimeClientTarget,
  arg: Arg,
  pin?: IntegrationHostWritePin
) => Promise<Result>

/** The endpoint and pairing a change may be sent under, or why none is sent. */
export type IntegrationHostAdmission =
  | { pin: IntegrationHostWritePin | undefined; target: RuntimeClientTarget }
  | string

/** Includes the pairing revision so a same-id re-pair drops stale rows, closes dialogs and re-reads. */
export function resolveIntegrationHostKey(
  environmentId: string | null,
  pairingRevision: number | undefined
): string {
  return environmentId ? `${environmentId}@${pairingRevision ?? ''}` : LOCAL_HOST_KEY
}

/** A machine-only host has no server name; the picker's own label names it. */
export function resolveIntegrationHostLabel(
  hostScope: SettingsHostScope,
  serverName: string | null
): string {
  return hostScope.target === null ? hostScope.label : (serverName ?? getLocalExecutionHostLabel())
}

/** Where a change of this integration goes, or the reason none is sent. */
export function resolveIntegrationHostAdmission({
  t,
  target,
  hostLabel,
  unsupportedNote,
  unreachable,
  acceptsWrites,
  environmentId,
  pairingRevision
}: {
  t: Translate
  target: RuntimeClientTarget | null
  hostLabel: string
  unsupportedNote: string
  unreachable: boolean
  acceptsWrites: boolean
  environmentId: string | null
  pairingRevision: number | undefined
}): IntegrationHostAdmission {
  if (!target) {
    return t(
      'auto.components.settings.SettingsHostScopePicker.machineOnlyNotice',
      '{{value0}} has no Orca server, so its server settings cannot be shown here. Choose this computer or one of its servers at the top of Settings.',
      { value0: hostLabel }
    )
  }
  if (unreachable) {
    return t('automations.hostUnreachable', "Couldn't reach {{host}}. Try again once it's back.", {
      host: hostLabel
    })
  }
  if (!acceptsWrites) {
    return unsupportedNote
  }
  return {
    pin: environmentId ? { expectedEnvironmentPairingRevision: pairingRevision } : undefined,
    target
  }
}

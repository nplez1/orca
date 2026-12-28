// A host's iMessage channel, as Photon holds it: read here, changed on the host that holds the keys. An
// account key is typed here and sent to that host once; nothing reads one back, so this side only ever
// learns status.
import { callRuntimeRpc } from '@/runtime/rpc/calls/runtime-rpc-call'
import { RuntimeRpcCallError } from '@/runtime/rpc/calls/runtime-rpc-result'
import { translate } from '@/i18n/i18n'
import { structuredAgentSessionTargetPlace } from '@/components/native-chat/pane/ownership/use-structured-agent-session-host-label'
import { useAppStore } from '@/store'
import { hostRefusalMessage, useHostRpcView, type HostRpcView } from './host-rpc-view'
import type {
  PhotonAddMemberInput,
  PhotonChannelStatus,
  PhotonConnectInput,
  PhotonCreateBotInput,
  PhotonDeleteProjectInput,
  PhotonReleaseBotInput,
  PhotonReleaseMemberInput,
  PhotonSpectrumConnectInput
} from '../../../shared/rpc-contract/bots-photon-params'
import type { ExecutionHostId } from '../../../shared/execution-host/execution-host'
import { botHostTarget } from './bot-hosts'

export function photonCalls(hostId: ExecutionHostId) {
  const target = botHostTarget(hostId)
  return {
    status: (): Promise<PhotonChannelStatus> =>
      callRuntimeRpc<PhotonChannelStatus, 'bots.photon.status'>(target, 'bots.photon.status', {}),
    connect: (params: PhotonConnectInput): Promise<PhotonChannelStatus> =>
      callRuntimeRpc<PhotonChannelStatus, 'bots.photon.connect'>(
        target,
        'bots.photon.connect',
        params
      ),
    createBot: (params: PhotonCreateBotInput): Promise<unknown> =>
      callRuntimeRpc(target, 'bots.photon.create', params),
    /** Points this bot at a Spectrum project the owner already runs. Creates nothing upstream, so there is
     *  no project and no number to wait for: the call proves the pair and starts reading. */
    connectSpectrum: (params: PhotonSpectrumConnectInput): Promise<unknown> =>
      callRuntimeRpc(target, 'bots.photon.spectrum.connect', params),
    addMember: (params: PhotonAddMemberInput): Promise<unknown> =>
      callRuntimeRpc(target, 'bots.photon.member.add', params),
    releaseMember: (params: PhotonReleaseMemberInput): Promise<unknown> =>
      callRuntimeRpc(target, 'bots.photon.member.release', params),
    releaseBot: (params: PhotonReleaseBotInput): Promise<unknown> =>
      callRuntimeRpc(target, 'bots.photon.bot.release', params),
    deleteProject: (params: PhotonDeleteProjectInput): Promise<unknown> =>
      callRuntimeRpc(target, 'bots.photon.project.delete', params),
    reconcile: (botId: string): Promise<{ repaired: boolean; notes: string[] }> =>
      callRuntimeRpc<{ repaired: boolean; notes: string[] }, 'bots.photon.reconcile'>(
        target,
        'bots.photon.reconcile',
        { botId }
      )
  }
}

export type PhotonChannelView = HostRpcView<PhotonChannelStatus>

/**
 * A host's own refusal, which names the fix; an older host named as such instead of as a refusal, because a
 * paired server that predates a method answers `method_not_found` and blaming the project would send the
 * owner to re-check a project that was never read; null when the call never reached a host at all, which is
 * what a transport failure leaves the caller to word.
 */
export function photonErrorMessage(error: unknown): string | null {
  if (error instanceof RuntimeRpcCallError && error.code === 'method_not_found') {
    // Whose Orca is old is the whole point: on a paired host, "this computer" names the wrong machine.
    const place = error.target
      ? structuredAgentSessionTargetPlace(useAppStore.getState(), error.target, translate)
      : null
    return place
      ? translate(
          'bots.photon.hostNeedsUpdate',
          'Orca on {{host}} is older and does not know this Photon method yet. Update Orca there, then try again.',
          { host: place }
        )
      : translate(
          'bots.photon.orcaNeedsUpdate',
          'This Orca is older and does not know this Photon method yet. Update it, then try again.'
        )
  }
  return hostRefusalMessage(error)
}

/** The channel as this host has it, re-read whenever `reload` is called or the host changes. */
export function usePhotonChannel(hostId: ExecutionHostId): {
  view: PhotonChannelView
  reload: () => void
} {
  return useHostRpcView(hostId, () => photonCalls(hostId).status())
}

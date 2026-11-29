// The local GitHub route's switch, as this computer answers it: the read is per host, the switch per
// bot, and both come back as the host's whole picture so "shared with N other bots" is not a second
// call. A host with no local route answers no method at all, and the row that asks is not offered.
import type { GhForwardHostState } from '../../../shared/rpc-contract/webhooks-params'
import type { ExecutionHostId } from '../../../shared/execution-host/execution-host'
import { botHostTarget } from './bot-hosts'
import { createConnectorHostState } from './connector-host-state'
import { RuntimeRpcCallError } from '@/runtime/rpc/calls/runtime-rpc-result'
import { callRuntimeRpc } from '@/runtime/rpc/calls/runtime-rpc-call'

export type GhForwardingView =
  | { status: 'loading' }
  /** This host has no local route: no method, or none it will serve. */
  | { status: 'off' }
  | { status: 'ready'; state: GhForwardHostState }
  | { status: 'failed'; error: string }

/** The first switch may install `gh-webhook` (its own deadline is 120 s), so this waits past that. */
const SET_TIMEOUT_MS = 180_000

function saysNoRoute(error: unknown): boolean {
  // The host's code, not its wording: a host without the method answers `method_not_found`, and one
  // that refuses the caller answers `forbidden` — neither is a failure this row can say anything about.
  if (error instanceof RuntimeRpcCallError) {
    if (error.code === 'method_not_found' || error.code === 'forbidden') {
      return true
    }
  }
  const message = error instanceof Error ? error.message : ''
  return (
    message.includes('webhooks_unavailable') || /unknown method|method_not_found/i.test(message)
  )
}

async function askGhForwarding(hostId: ExecutionHostId): Promise<GhForwardingView> {
  try {
    const state = await callRuntimeRpc<GhForwardHostState>(
      botHostTarget(hostId),
      'webhooks.forwardState'
    )
    return { status: 'ready', state }
  } catch (error) {
    if (saysNoRoute(error)) {
      return { status: 'off' }
    }
    return {
      status: 'failed',
      error: error instanceof RuntimeRpcCallError || error instanceof Error ? error.message : ''
    }
  }
}

const forwarding = createConnectorHostState<GhForwardingView>({
  loading: { status: 'loading' },
  ask: askGhForwarding,
  // Every field matters to the row: a repo started, a subscriber joined, gh went.
  shape: (view) => (view.status === 'ready' ? JSON.stringify(view.state) : null),
  returnUrl: () => null
})

export const readGhForwarding = forwarding.read
export const refreshGhForwarding = forwarding.refresh
export const useGhForwarding = forwarding.useView

/**
 * The switch one bot turns: on subscribes it to its repos (or `repos`), off drops it. Throws the host's
 * own reason (`gh_signed_out`, `gh_missing`, `gh_webhook_missing`, `invalid_repos`, `no_repos`), which
 * the row says in words. The first switch may install `gh-webhook`, so the call is given time for it.
 */
export async function setGhForwarding(
  hostId: ExecutionHostId,
  botId: string,
  on: boolean,
  repos?: readonly string[]
): Promise<void> {
  await callRuntimeRpc<GhForwardHostState>(
    botHostTarget(hostId),
    'webhooks.forwardSet',
    {
      botId,
      on,
      ...(repos && repos.length > 0 ? { repos: [...repos] } : {})
    },
    // An install is ~140 s at its deadline; the default call would give up first and show a refusal
    // for a switch that then turns on by itself.
    { timeoutMs: SET_TIMEOUT_MS }
  )
  await refreshGhForwarding(hostId)
}

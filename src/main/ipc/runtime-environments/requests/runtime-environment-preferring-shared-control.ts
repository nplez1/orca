import type { RuntimeCapability } from '../../../../shared/remote-runtime/protocol/protocol-version'
import type { PairedRuntimeConnection } from '../../../../shared/remote-runtime/pairing/paired-runtime-connection'
import type { RuntimeRpcResponse } from '../../../../shared/remote-runtime/rpc/runtime-rpc-envelope'
import { sendRemoteRuntimeRequestOnSocket } from '../../../../shared/remote-runtime/requests/remote-runtime-request-socket'
import { runtimeEnvironmentConnectionPairingKey } from '../connections/runtime-environment-capability-evidence'
import { sharedControlConnections } from '../connections/runtime-environment-connection-caches'

/**
 * A steady-state call on the host's already-ready shared control socket, and a socket of its own
 * only when none is ready. Opening and closing an ephemeral socket blocks the main process for a
 * second under a macOS socket content filter (#553).
 */
export async function sendRemoteRuntimeRequestPreferringSharedControl<TResult>(
  environmentId: string,
  connection: PairedRuntimeConnection,
  method: string,
  params: unknown,
  timeoutMs: number,
  options: {
    signal?: AbortSignal
    clientCapabilities?: readonly RuntimeCapability[]
  } = {}
): Promise<RuntimeRpcResponse<TResult>> {
  const shared = sharedControlConnections.get(environmentId)
  if (
    shared !== undefined &&
    shared.pairingKey === runtimeEnvironmentConnectionPairingKey(connection) &&
    shared.connection.isReady()
  ) {
    return shared.connection.request<TResult>(method, params, timeoutMs, undefined, options.signal)
  }
  return sendRemoteRuntimeRequestOnSocket<TResult>(
    connection,
    method,
    params,
    timeoutMs,
    undefined,
    undefined,
    options.signal,
    options.clientCapabilities
  )
}

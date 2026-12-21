import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PairedRuntimeConnection } from '../../../../shared/remote-runtime/pairing/paired-runtime-connection'
import type { RemoteRuntimeSharedControlConnection } from '../../../../shared/remote-runtime/control/remote-runtime-shared-control-connection'
import { runtimeEnvironmentConnectionPairingKey } from '../connections/runtime-environment-capability-evidence'
import { sharedControlConnections } from '../connections/runtime-environment-connection-caches'

const { dial } = vi.hoisted(() => ({ dial: vi.fn() }))

vi.mock('../../../../shared/remote-runtime/requests/remote-runtime-request-socket', () => ({
  sendRemoteRuntimeRequestOnSocket: dial
}))

import { sendRemoteRuntimeRequestPreferringSharedControl } from './runtime-environment-preferring-shared-control'

const ENVIRONMENT_ID = 'env-1'
const CONNECTION: PairedRuntimeConnection = {
  endpoint: 'ws://192.168.1.50:64079',
  hostPublicKeyB64: 'a2V5',
  credential: { kind: 'token', deviceToken: 'device-token' }
}
const OK = { id: 'status.get', ok: true, result: {}, _meta: { runtimeId: 'rt' } }

function sharedConnection(ready: boolean): RemoteRuntimeSharedControlConnection {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the helper reads only isReady and request.
  return {
    isReady: () => ready,
    request: vi.fn(async () => OK)
  } as unknown as RemoteRuntimeSharedControlConnection
}

function cache(connection: RemoteRuntimeSharedControlConnection, pairingKey?: string): void {
  sharedControlConnections.set(ENVIRONMENT_ID, {
    pairingKey: pairingKey ?? runtimeEnvironmentConnectionPairingKey(CONNECTION),
    connection,
    answeredAt: () => null
  })
}

afterEach(() => {
  sharedControlConnections.delete(ENVIRONMENT_ID)
  dial.mockReset()
})

describe('steady-state requests prefer the ready shared control socket', () => {
  it('rides the ready control socket instead of opening a socket of its own', async () => {
    const shared = sharedConnection(true)
    cache(shared)

    await sendRemoteRuntimeRequestPreferringSharedControl(
      ENVIRONMENT_ID,
      CONNECTION,
      'host.graph',
      {},
      5_000
    )

    expect(shared.request).toHaveBeenCalledWith('host.graph', {}, 5_000, undefined, undefined)
    expect(dial).not.toHaveBeenCalled()
  })

  it('opens a socket of its own only when no ready control socket is there', async () => {
    dial.mockResolvedValue(OK)
    cache(sharedConnection(false))

    await sendRemoteRuntimeRequestPreferringSharedControl(
      ENVIRONMENT_ID,
      CONNECTION,
      'host.graph',
      {},
      5_000
    )

    expect(dial).toHaveBeenCalledWith(
      CONNECTION,
      'host.graph',
      {},
      5_000,
      undefined,
      undefined,
      undefined,
      undefined
    )
  })

  it('does not ride a control socket cached for another pairing', async () => {
    dial.mockResolvedValue(OK)
    const shared = sharedConnection(true)
    cache(shared, 'another-pairing')

    await sendRemoteRuntimeRequestPreferringSharedControl(
      ENVIRONMENT_ID,
      CONNECTION,
      'host.graph',
      {},
      5_000
    )

    expect(shared.request).not.toHaveBeenCalled()
    expect(dial).toHaveBeenCalledTimes(1)
  })

  it('dials when no shared control socket is cached for the environment', async () => {
    dial.mockResolvedValue(OK)

    await sendRemoteRuntimeRequestPreferringSharedControl(
      ENVIRONMENT_ID,
      CONNECTION,
      'host.graph',
      {},
      5_000
    )

    expect(dial).toHaveBeenCalledTimes(1)
  })

  it('forwards the abort signal to whichever path it takes', async () => {
    dial.mockResolvedValue(OK)
    const signal = new AbortController().signal
    await sendRemoteRuntimeRequestPreferringSharedControl(
      ENVIRONMENT_ID,
      CONNECTION,
      'host.graph',
      {},
      5_000,
      { signal }
    )
    expect(dial).toHaveBeenCalledWith(
      CONNECTION,
      'host.graph',
      {},
      5_000,
      undefined,
      undefined,
      signal,
      undefined
    )

    const shared = sharedConnection(true)
    cache(shared)
    await sendRemoteRuntimeRequestPreferringSharedControl(
      ENVIRONMENT_ID,
      CONNECTION,
      'host.graph',
      {},
      5_000,
      { signal }
    )
    expect(shared.request).toHaveBeenCalledWith('host.graph', {}, 5_000, undefined, signal)
  })
})

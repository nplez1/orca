// @vitest-environment happy-dom

import { beforeEach, describe, expect, it } from 'vitest'
import type { RuntimeStatus } from '../../../../../shared/remote-runtime/session-graph/runtime-session-contracts'
import { RUNTIME_PROTOCOL_VERSION } from '../../../../../shared/remote-runtime/protocol/protocol-version'
import { getRuntimeEnvironmentStatus } from './runtime-compatibility-probe'
import { runtimeCompatibilityChecks } from './runtime-compatibility-cache'

const ENV = 'env-status-refresh'

const STATUS: RuntimeStatus = {
  runtimeId: 'runtime-host',
  machineName: 'Owner Mac',
  rendererGraphEpoch: 1,
  graphStatus: 'ready',
  authoritativeWindowId: null,
  liveTabCount: 0,
  liveLeafCount: 0,
  protocolVersion: RUNTIME_PROTOCOL_VERSION,
  capabilities: [],
  deviceScope: 'runtime'
}

type Call = (request: { selector: string; method: string }) => Promise<unknown>

function installApi(call: Call): void {
  ;(window as unknown as { api: unknown }).api = { runtimeEnvironments: { call } }
}

function answer(): Promise<unknown> {
  return Promise.resolve({ ok: true, result: STATUS, _meta: { runtimeId: 'runtime-host' } })
}

describe('getRuntimeEnvironmentStatus', () => {
  beforeEach(() => {
    runtimeCompatibilityChecks.clear()
  })

  // A sync subscriber keys on the cached status: blanking it to null mid-refresh flips a view's
  // runtimeId, which re-subscribes the caller and re-probes, so the loop never yields to a timer.
  it('keeps the last observed status for sync readers while a refresh is in flight', async () => {
    installApi(answer)
    await getRuntimeEnvironmentStatus(ENV)
    expect(runtimeCompatibilityChecks.get(ENV)?.status).toEqual(STATUS)

    let release = (): void => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    installApi(async () => {
      await held
      return answer()
    })

    const refresh = getRuntimeEnvironmentStatus(ENV)
    expect(runtimeCompatibilityChecks.get(ENV)?.status).toEqual(STATUS)

    release()
    await expect(refresh).resolves.toEqual(STATUS)
  })

  it('drops the carried status when the refresh fails, so the next call probes again', async () => {
    installApi(answer)
    await getRuntimeEnvironmentStatus(ENV)

    installApi(async () => {
      throw new Error('transport closed')
    })

    await expect(getRuntimeEnvironmentStatus(ENV)).rejects.toThrow('transport closed')
    expect(runtimeCompatibilityChecks.get(ENV)).toBeUndefined()
  })
})

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { HostMeshState } from '../../shared/host-mesh/host-mesh-contract'
import { createHostMeshStore } from './host-mesh-store'
import { isMeshOwnedDeviceRow } from './host-mesh-owned-device-rows'

const testState = { dir: '' }

function groupState(memberKey: string): HostMeshState {
  return {
    groupId: 'group-1',
    epoch: 7,
    selfKey: 'key-self',
    members: [{ hostKey: memberKey, label: 'Studio', addedAtEpoch: 1 }],
    tombstones: [],
    links: { outbound: {}, inbound: {} },
    names: {},
    routes: {}
  }
}

function store() {
  return createHostMeshStore({ userDataPath: testState.dir })
}

describe('a mesh-owned device row is not an owner pairing notice', () => {
  beforeEach(() => {
    testState.dir = mkdtempSync(join(tmpdir(), 'orca-mesh-owned-rows-'))
  })

  afterEach(() => {
    rmSync(testState.dir, { recursive: true, force: true })
  })

  it('identifies only rows the mesh minted for a joined member', () => {
    store().write(groupState('key-member'))
    store().recordPeer('key-member', { deviceRowId: 'mesh-row', minted: true })
    store().recordPeer('key-other', { deviceRowId: 'stranger-row', minted: true })
    store().recordPeer('key-member', { deviceRowId: 'owner-row' })

    expect(isMeshOwnedDeviceRow('mesh-row', testState.dir)).toBe(true)
    expect(isMeshOwnedDeviceRow('owner-row', testState.dir)).toBe(false)
    expect(isMeshOwnedDeviceRow('stranger-row', testState.dir)).toBe(false)
  })

  it('leaves rows the owner must manage alone once the mesh is switched off', () => {
    store().write(groupState('key-member'))
    store().recordPeer('key-member', { deviceRowId: 'mesh-row', minted: true })
    store().writeSettings({ enabled: false })

    expect(isMeshOwnedDeviceRow('mesh-row', testState.dir)).toBe(false)
  })
})

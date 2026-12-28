import type { HostGraphAdjacency } from '../../shared/host-graph/host-graph-contract'
import { listEnvironments } from '../../shared/remote-runtime/host-store/runtime-environment-store'
import { getCanonicalUserDataPath } from '../persistence/loading-store/user-data-path'
import { loadTrustedHostKeys } from '../ssh/host-keys/ssh-host-key-store'
import { getRegisteredSshState, listRegisteredSshTargets } from '../ssh/targets/ssh-target-registry'
import { buildOwnAdjacency, type HostGraphOwnEdgeSources } from './host-graph-own-edges'
import { connectedHostGraphEnvironmentIds } from './host-graph-connection-state'
import { readSelfMachineRef, selfLabel } from './host-graph-self-identity'

/**
 * This machine's own adjacency, assembled from the real stores.
 *
 * Why every read degrades to empty: a host that cannot list its own targets must still answer, or one
 * unreadable store removes it from every peer's fleet instead of showing it with no edges.
 */
export async function readLocalAdjacency(): Promise<HostGraphAdjacency> {
  const readSafely = async <T>(read: () => T | Promise<T>, fallback: T): Promise<T> => {
    try {
      return await read()
    } catch {
      return fallback
    }
  }
  // Why the canonical path helper rather than the Electron registry root: these methods answer peers from
  // orcad and the CLI too, where `electron` cannot be imported at all. Both resolve the same directory.
  const root = getCanonicalUserDataPath()
  const [environments, sshTargets, trustedHostKeys] = await Promise.all([
    readSafely<HostGraphOwnEdgeSources['environments']>(() => listEnvironments(root), []),
    readSafely<HostGraphOwnEdgeSources['sshTargets']>(() => listRegisteredSshTargets(), []),
    readSafely<HostGraphOwnEdgeSources['trustedHostKeys']>(
      async () => (await loadTrustedHostKeys()).records,
      []
    )
  ])
  const connectedSshTargetIds = [
    ...sshTargets
      .filter((target) => getRegisteredSshState(target.id)?.status === 'connected')
      .map((target) => target.id),
    // Why environment ids here too: a pairing is connected on its own transport, not over an SSH
    // tunnel, and a host that reported its pairings as idle would be relayed as idle everywhere.
    ...connectedHostGraphEnvironmentIds()
  ]
  return buildOwnAdjacency({
    now: Date.now(),
    // Why the host's own keys: a peer names this machine by the pairing key it recorded, so without
    // them this host cannot recognise its own row in the fleet it asks about.
    self: { label: selfLabel(), ...(await readSelfMachineRef(root)) },
    environments,
    sshTargets,
    trustedHostKeys,
    connectedSshTargetIds
  })
}

import { prefixRpcMethodGroup, type LazyRpcMethodGroup } from '../lazy-rpc-method-group'

/**
 * This fork's RPC domains, loaded on the first call that names one.
 *
 * Why one group for five domains: `src/main/host-mesh/fork-rpc-methods.ts` already aggregates them
 * behind the single import the upstream registry spreads, so the lazy half keeps that one seam
 * instead of adding five that a sync would have to reconcile separately.
 */
export const LAZY_FORK_RPC_METHOD_GROUPS = [
  prefixRpcMethodGroup(
    ['bots.photon.', 'hostGraph.', 'hostMesh.', 'hostSettings.', 'sessionSummary.'],
    async () => (await import('../../../host-mesh/fork-rpc-methods')).FORK_RPC_METHODS
  )
] as const satisfies readonly LazyRpcMethodGroup[]

import { readThroughLinearCache } from './linear-cache-read-through'
import type { LinearFetchOptions, LinearSlice } from './linear-slice-contract'
import { linearListTeams } from '@/runtime/linear/runtime-linear-project-client'
import {
  getSelectedWorkspaceId,
  linearTeamsCacheKey,
  shouldRefreshStatusAfterRead,
  TEAM_CACHE_TTL
} from './linear-cache'
import { inflightTeamRequests } from './linear-slice-request-state'
import {
  getLinearReadScope,
  linearReadWriteGuard,
  scopedLinearCacheKey
} from './linear-slice-scope'
import type { AppStoreGet, AppStoreSet } from '../../types'

export function createLinearTeamActions(
  set: AppStoreSet,
  get: AppStoreGet
): Pick<LinearSlice, 'getCachedLinearTeams' | 'listLinearTeams'> {
  return {
    getCachedLinearTeams: (workspaceId, options) => {
      const scope = getLinearReadScope(get().settings, options?.sourceContext)
      const key = linearTeamsCacheKey(workspaceId ?? getSelectedWorkspaceId(get().linearStatus))
      return get().linearTeamCache[scopedLinearCacheKey(scope, key)]?.data ?? null
    },

    listLinearTeams: async (workspaceId, options?: LinearFetchOptions) => {
      const scope = getLinearReadScope(get().settings, options?.sourceContext)
      const resolvedWorkspaceId = workspaceId ?? getSelectedWorkspaceId(get().linearStatus)
      const cacheKey = scopedLinearCacheKey(scope, linearTeamsCacheKey(resolvedWorkspaceId))
      const rejectReadError = options?.rejectReadError === true
      // Why captured: an auth failure still refreshes status before the read rejects.
      let failure: { error: unknown } | null = null
      return readThroughLinearCache({
        get,
        action: 'listLinearTeams',
        contextKey: scope.contextKey,
        cacheKey,
        workspaceId: resolvedWorkspaceId,
        force: options?.force,
        ttl: TEAM_CACHE_TTL,
        empty: [],
        inflight: inflightTeamRequests,
        canWrite: linearReadWriteGuard(scope, get),
        selectCache: (s) => s.linearTeamCache,
        updateCache: (update) => set((s) => ({ linearTeamCache: update(s.linearTeamCache) })),
        fetch: () =>
          linearListTeams(scope.settings, resolvedWorkspaceId).catch((error: unknown) => {
            failure = { error }
            throw error
          }),
        // The refresh after settling covers these scopes; checking here too would send two.
        onAuthError: () => {
          if (!shouldRefreshStatusAfterRead(resolvedWorkspaceId, get().linearStatus)) {
            void get().checkLinearConnection(true)
          }
          if (rejectReadError) {
            throw failure?.error
          }
          return []
        },
        onError: (error, cached) => {
          // A revoked token must still flip connection status when the caller wants the failure.
          if (rejectReadError) {
            throw error
          }
          return cached?.data ?? []
        }
      })
    }
  }
}

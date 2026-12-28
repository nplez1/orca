import { aiVaultAppliedScopePaths, requestedAiVaultSessionDepth } from './ai-vault-session-depth'
import { aiVaultHostListQuery } from '../session-display/ai-vault-session-filters'
import type { AiVaultListArgs } from '../contracts/ai-vault-types'

/** The local cache and coordinator entry for one scope and scan depth. */
export function aiVaultLocalScanKey(args?: AiVaultListArgs): string {
  return JSON.stringify({
    key: aiVaultLocalScanScopeKey(args),
    depth: requestedAiVaultSessionDepth(args)
  })
}

// The query is part of the scope, not a filter applied afterwards: the host
// answers a filtered request from a different result set, so a filtered listing
// must never be served for an unfiltered one (nor the reverse).
export function aiVaultLocalScanScopeKey(args?: AiVaultListArgs): string {
  return JSON.stringify({
    scopePaths: [...new Set(aiVaultAppliedScopePaths(args) ?? [])].sort(),
    ...aiVaultListKeyFlags(args),
    query: aiVaultHostListQuery(args?.query ?? '')
  })
}

/** The flags that change which sessions a list holds, so lists that differ in one never share a result. */
export function aiVaultListKeyFlags(args?: AiVaultListArgs) {
  return {
    includeAntigravityIdeSessions: args?.includeAntigravityIdeSessions === true,
    ...(args?.includeArchived === true ? { includeArchived: true } : {}),
    // A scope-only result lacks the newest sessions elsewhere, so it never serves a full request.
    ...(args?.scopeOnly === true ? { scopeOnly: true } : {})
  }
}

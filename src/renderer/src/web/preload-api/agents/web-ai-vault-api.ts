import {
  createSessionSearchClient,
  unavailableSessionSearchStatus
} from '../../../../../shared/ai-vault/search/ai-vault-search-client'
import type { PreloadApi } from '../../../../../preload/api-types'
import {
  AI_VAULT_COPY_COMMAND_TIMEOUT_MS,
  runtimeAiVaultResumeParams,
  type AiVaultPrepareSessionResumeRequest,
  type AiVaultPrepareSessionResumeResult
} from '../../../../../shared/ai-vault/resume/ai-vault-resume-preparation'
import type { AiVaultDeleteSessionArgs } from '../../../../../shared/ai-vault/contracts/ai-vault-session-deletion'
import {
  AI_VAULT_SESSION_HANDOFF_TIMEOUT_MS,
  readAiVaultSessionHandoffResult,
  type AiVaultSessionHandoffArgs
} from '../../../../../shared/ai-vault/contracts/ai-vault-session-handoff'
import type {
  AiVaultSessionTitlesArgs,
  AiVaultSessionTitlesResult
} from '../../../../../shared/ai-vault/contracts/ai-vault-session-title'
import type {
  AiVaultListArgs,
  AiVaultListResult
} from '../../../../../shared/ai-vault/contracts/ai-vault-types'
import { aiVaultAppliedScopePaths } from '../../../../../shared/ai-vault/scanning/ai-vault-session-depth'
import {
  aiVaultPartialListIssue,
  readAiVaultListPages
} from '../../../../../shared/ai-vault-list-pages'
import {
  normalizeExecutionHostId,
  normalizeExecutionHostScope,
  toRuntimeExecutionHostId,
  type ExecutionHostId,
  type ExecutionHostScope
} from '../../../../../shared/execution-host/execution-host'

import {
  assertEnvironmentPairing,
  callRuntimeEnvelope,
  callRuntimeResult
} from '../../runtime/client/web-runtime-calls'
import {
  applyHeldBrowserAiVaultDelta,
  browserHeldAiVaultList,
  rememberBrowserAiVaultList,
  reusedBrowserAiVaultList
} from '../web-ai-vault-list-sync'
import {
  readRuntimeAiVaultDeleteSessionResponse,
  runtimeAiVaultDeleteSessionParams
} from '../../../../../shared/ai-vault/contracts/ai-vault-runtime-session-delete'
import { requireActiveEnvironment } from '../../runtime/client/web-runtime-session'
import { noopUnsubscribe } from '../web-storage'
import { translate } from '@/i18n/i18n'

/** One listing identity: the same host, scope, depth and opt-ins is the same list. */
function browserListKey(
  environmentId: string,
  args: AiVaultListArgs | undefined,
  requestedScope: ExecutionHostScope
): string {
  return JSON.stringify([
    environmentId,
    requestedScope,
    // Canonical like the desktop key: the same paths in another order are the same listing.
    [...new Set(args?.scopePaths ?? [])].sort(),
    args?.limit ?? null,
    args?.unlimited === true,
    args?.includeAntigravityIdeSessions === true,
    args?.includeArchived === true
  ])
}

export function createWebAiVaultApi(): NonNullable<Partial<PreloadApi>['aiVault']> {
  const search = createSessionSearchClient(
    (method, params) => callRuntimeResult(method, params),
    'relay'
  )
  return {
    // A browser searches only its selected paired runtime.
    searchSessions: (request, executionHostScope) =>
      addressesOwnRuntime(executionHostScope)
        ? search.searchSessions(request)
        : Promise.resolve({ kind: 'unavailable', reason: 'no-service' }),
    searchStatus: (executionHostScope) =>
      addressesOwnRuntime(executionHostScope)
        ? search.searchStatus()
        : Promise.resolve(unavailableSessionSearchStatus()),
    // Host-index consent requires the desktop operator’s settings surface.
    setSearchEnabled: () => Promise.reject(new Error('unsupported')),
    clearSearchIndex: () =>
      Promise.reject(new Error('Clearing Agent Session History is unavailable in the browser.')),
    listSessions: async (args?: AiVaultListArgs) => {
      const environment = requireActiveEnvironment()
      const executionHostId = toRuntimeExecutionHostId(environment.id)
      const requestedScope = normalizeExecutionHostScope(
        args?.executionHostScope ?? executionHostId
      )
      if (requestedScope !== 'all' && requestedScope !== executionHostId) {
        return webAiVaultUnavailableResult(requestedScope)
      }
      const listKey = browserListKey(environment.id, args, requestedScope)
      const held = browserHeldAiVaultList(listKey)
      const hostPairingRevision = environment.pairingRevision ?? environment.createdAt
      // Fence later host mutations on these rows to the pairing that listed them.
      const withHostPairingRevision = (result: AiVaultListResult): AiVaultListResult =>
        result.sessions
          ? {
              ...result,
              sessions: result.sessions.map((session) => ({ ...session, hostPairingRevision }))
            }
          : result
      // Why: no local filesystem in the browser, so every history scan runs on and is stamped as
      // the paired runtime host. The reply is drained page by page because the paired connection
      // refuses any frame over 4 MiB, and a refresh asks for only the rows that changed.
      const read = await readAiVaultListPages({
        firstPageArgs: {
          includeAntigravityIdeSessions: args?.includeAntigravityIdeSessions,
          includeArchived: args?.includeArchived,
          limit: args?.limit,
          // Why: the host applies the depth, so a browser that drops it here serves the host's
          // default cap however the panel's depth is set.
          unlimited: args?.unlimited,
          force: args?.force,
          ...(requestedScope === executionHostId && args?.afterFingerprint !== undefined
            ? { afterFingerprint: args.afterFingerprint }
            : {}),
          ...(held ? { syncFromFingerprint: held.fingerprint } : {}),
          ...(args?.scopeOnly === true ? { scopeOnly: true } : {}),
          scopePaths: aiVaultAppliedScopePaths(args)
        },
        fetchPage: (pageArgs) =>
          callRuntimeResult<AiVaultListResult>('aiVault.listSessions', {
            ...pageArgs,
            executionHostId
          })
      })
      // Why the held list survives a failed or partial read: it is still the list its fingerprint
      // names, so the next refresh can ask for the difference from it instead of the whole history.
      if (read.kind === 'failed') {
        throw read.error
      }
      if (read.kind === 'partial') {
        return withHostPairingRevision({
          ...read.result,
          issues: [
            ...read.result.issues,
            aiVaultPartialListIssue({
              executionHostId,
              path: environment.id,
              error: read.error
            })
          ]
        })
      }
      if (read.result.unchanged) {
        // Why pass it through when the held list names a different body: the renderer treats
        // `unchanged` as "ask again for the body", and relabelling a list with a fingerprint it
        // does not match would break the next diff. The held list stays: it is still valid at its
        // own fingerprint.
        if (!held || held.fingerprint !== read.result.fingerprint) {
          return withHostPairingRevision(read.result)
        }
        const reused = reusedBrowserAiVaultList(held, read.result)
        rememberBrowserAiVaultList(listKey, reused)
        return withHostPairingRevision(reused)
      }
      if (read.result.syncDelta) {
        if (!held) {
          throw new Error('The host answered with changes to a list this client does not hold.')
        }
        const rebuilt = applyHeldBrowserAiVaultDelta(held, read.result)
        rememberBrowserAiVaultList(listKey, rebuilt)
        return withHostPairingRevision(rebuilt)
      }
      rememberBrowserAiVaultList(listKey, read.result)
      return withHostPairingRevision(read.result)
    },
    resolveSessionTitles: (args: AiVaultSessionTitlesArgs) => {
      const environment = requireActiveEnvironment()
      const executionHostId = toRuntimeExecutionHostId(environment.id)
      if (
        args.executionHostScope &&
        normalizeExecutionHostScope(args.executionHostScope) !== executionHostId
      ) {
        return Promise.resolve({ titles: [] })
      }
      return callRuntimeResult<AiVaultSessionTitlesResult>('aiVault.resolveSessionTitles', {
        requests: args.requests
      }).catch(() => ({ titles: [] }))
    },
    // No RPC cancel verb; refreshId drops late results, but the unused scan runs until its timeout.
    cancelListSessions: () => Promise.resolve(),
    prepareSessionResume: async (args: AiVaultPrepareSessionResumeRequest) => {
      const copying = 'copyCommandOnly' in args
      let beforeSend: (() => void) | undefined
      if (copying) {
        if (!addressesOwnRuntime(args.executionHostId) || args.hostPairingRevision === undefined) {
          return { useRealCodexHome: false }
        }
        const id = requireActiveEnvironment().id
        beforeSend = () => assertEnvironmentPairing(id, args.hostPairingRevision)
      }
      return callRuntimeResult<AiVaultPrepareSessionResumeResult>(
        'aiVault.prepareSessionResume',
        runtimeAiVaultResumeParams(args),
        copying ? AI_VAULT_COPY_COMMAND_TIMEOUT_MS : undefined,
        undefined,
        beforeSend
      )
    },
    // A browser reaches only its own paired runtime; an older one leaves the preview hand-off.
    prepareSessionHandoff: async (args: AiVaultSessionHandoffArgs) => {
      if (!addressesOwnRuntime(args.executionHostId)) {
        return {}
      }
      const result = await callRuntimeResult<unknown>(
        'aiVault.prepareSessionHandoff',
        { agent: args.agent, filePath: args.filePath, sessionId: args.sessionId },
        AI_VAULT_SESSION_HANDOFF_TIMEOUT_MS
      ).catch(() => null)
      return readAiVaultSessionHandoffResult(result)
    },
    // Why: no server-side RPC for subagent transcript listing yet, so report an empty (not erroring) result.
    listSubagentSessions: () => Promise.resolve({ sessions: [], issues: [] }),
    // Why: full first-prompt re-parse is local-FS only; web/runtime falls back to preview text.
    getFirstUserPrompt: () => Promise.resolve({ prompt: null }),
    // A browser can delete only on its own paired runtime, which validates the path itself.
    deleteSession: async (args: AiVaultDeleteSessionArgs) => {
      if (!addressesOwnRuntime(args.executionHostId)) {
        return { outcome: 'rejected', agent: args.agent, reason: 'non-local-host' }
      }
      assertEnvironmentPairing(
        requireActiveEnvironment().id,
        args.expectedEnvironmentPairingRevision
      )
      return readRuntimeAiVaultDeleteSessionResponse(
        await callRuntimeEnvelope('aiVault.deleteSession', runtimeAiVaultDeleteSessionParams(args)),
        args.agent
      )
    },
    onWindowFocused: () => noopUnsubscribe,
    // Why: the runtime RPC has no progress stream, so the panel keeps its plain spinner here.
    getScanProgress: () => Promise.resolve(null),
    onScanProgress: () => noopUnsubscribe,
    onScanPartialSessions: () => noopUnsubscribe
  }
}

// Malformed scopes must not become everything; all is a desktop merge and cannot address this browser’s runtime.
function addressesOwnRuntime(executionHostScope: ExecutionHostScope | undefined): boolean {
  const ownRuntimeId = toRuntimeExecutionHostId(requireActiveEnvironment().id)
  return (
    executionHostScope === undefined ||
    normalizeExecutionHostId(executionHostScope) === ownRuntimeId
  )
}

export function webAiVaultUnavailableResult(executionHostId: ExecutionHostId): AiVaultListResult {
  return {
    sessions: [],
    issues: [
      {
        executionHostId,
        agent: 'codex',
        path: executionHostId,
        message: translate(
          'auto.web.webPreloadApi.aiVaultUnavailableForHost',
          'Agent Session History is not available for this execution host.'
        )
      }
    ],
    scannedAt: new Date().toISOString()
  }
}

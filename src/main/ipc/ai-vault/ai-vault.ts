/* eslint-disable max-lines -- Why: upstream-owned and at 287 of its 300-line budget at the sync base; the fork's host leg sync and bounded scope-key narrowing ride inside it, and splitting costs a permanent sync hunk. */
import { scanLocalAiVaultSessionsAsIssue } from './ai-vault-local-scan'
import {
  captureRuntimeAiVaultProjectionDependency,
  type AiVaultProjectionDependency
} from './ai-vault-projection-dependency'
import type { IpcHandleRegistrar } from '../lazy-ipc-handle-group'
import type {
  AiVaultScanPartialSessionsUpdate,
  AiVaultScanProgressUpdate
} from '../../../shared/ai-vault/scanning/ai-vault-scan-progress'
import type { AiVaultSessionPathRemover } from '../../ai-vault/deletion/session-delete'
import { configureAiVaultSessionSources } from '../../ai-vault/discovery/ai-vault-scan-roots'
import { resetAiVaultSessionListCacheForTests } from '../../ai-vault/listing/cached-session-list'
import type { AiVaultSessionSources } from '../../ai-vault/discovery/ai-vault-scan-roots'
import { deleteAiVaultSession, registerAiVaultDeleteHandler } from './ai-vault-delete'
import { listAiVaultSubagentSessions } from './ai-vault-subagent-list'
import {
  aiVaultScanIssueResult,
  cancelledAiVaultListResult,
  mergeAiVaultListResults
} from '../../ai-vault/listing/session-list-results'
import type { AiVaultDeleteSessionArgs } from '../../../shared/ai-vault/contracts/ai-vault-session-deletion'

import {
  AI_VAULT_SCOPE_PATHS_MAX_COUNT,
  AI_VAULT_SINGLE_HOST_LIST_TIMEOUT_MS,
  isAiVaultScanCancelledError,
  type AiVaultFirstUserPromptArgs,
  type AiVaultListArgs,
  type AiVaultListResult,
  type AiVaultSubagentListArgs,
  type AiVaultSubagentListResult
} from '../../../shared/ai-vault/contracts/ai-vault-types'
import { handleAiVaultGetFirstUserPrompt } from '../../ai-vault/prompts/session-first-user-prompt-handler'
import { registerAiVaultResumeHandler, type AiVaultResumeHandlerOptions } from './ai-vault-resume'
import {
  LOCAL_EXECUTION_HOST_ID,
  parseRoutableExecutionHostId,
  requestedExecutionHostScope,
  toRuntimeExecutionHostId,
  type ExecutionHostId
} from '../../../shared/execution-host/execution-host'
import { createSenderScopedRequestCancellations } from '../renderer-requests/sender-scoped-request-cancellation'
import { discoverAiVaultHosts, type AiVaultHostDiscoveryResult } from './ai-vault-host-discovery'
import {
  scanRuntimeAiVaultSessions,
  type RuntimeAiVaultHostInfo,
  type RuntimeAiVaultScanner
} from '../../ai-vault/runtime-hosts/ai-vault-runtime-scan'
import {
  createAiVaultListScanCoordinator,
  invalidateAiVaultHostLegCache,
  resetAiVaultHostLegCacheForTests,
  scanHostLegWithCache
} from './ai-vault-host-leg-cache'
import { resetAiVaultHostLegSyncForTests } from '../ai-vault-host-leg-sync'
import {
  aiVaultAppliedScopePaths,
  requestedAiVaultSessionDepth
} from '../../../shared/ai-vault/scanning/ai-vault-session-depth'
import { aiVaultHostListQuery } from '../../../shared/ai-vault/session-display/ai-vault-session-filters'
import { aiVaultLegSyncScan, legListArgs } from '../ai-vault-leg-request'
import type {
  AiVaultSessionTitlesArgs,
  AiVaultSessionTitlesResult
} from '../../../shared/ai-vault/contracts/ai-vault-session-title'
import {
  resolveAiVaultSessionTitlesByHost,
  type RuntimeAiVaultSessionTitleResolver
} from './ai-vault-session-title-routing'
import {
  OPENS_EVERY_STRUCTURED_CHAT,
  projectStructuredAiVaultSessions
} from '../../ai-vault/structured-sessions/structured-session-ownership'
import {
  allHostsRuntimeScanDrainMs,
  allHostsRuntimeScanTimeoutMs
} from './ai-vault-all-host-timeouts'
import { registerAiVaultScanProgressBroadcast } from './ai-vault-scan-progress-broadcast'
import { englishTranslate } from '../../../shared/i18n/english-translate'
import { getRuntimeDesktopSurface } from '../../runtime/construction/runtime-desktop-surface'

type AiVaultHandlerOptions = AiVaultSessionSources &
  AiVaultResumeHandlerOptions & {
    getUserDataPath?: () => string
    removePath?: AiVaultSessionPathRemover
    broadcastScanProgress?: (update: AiVaultScanProgressUpdate) => void
    broadcastScanPartialSessions?: (update: AiVaultScanPartialSessionsUpdate) => void
    getActiveRuntimeAiVaultHostInfos?: () =>
      | readonly RuntimeAiVaultHostInfo[]
      | Promise<readonly RuntimeAiVaultHostInfo[]>
    scanRuntimeAiVaultSessions?: RuntimeAiVaultScanner
    resolveRuntimeAiVaultSessionTitles?: RuntimeAiVaultSessionTitleResolver
  }

type AiVaultScanHostScope =
  | { scope: ExecutionHostId }
  | { scope: 'all'; runtimeHosts: AiVaultHostDiscoveryResult<RuntimeAiVaultHostInfo> }

let scanCoordinator = createAiVaultListScanCoordinator()
let handlerOptions: AiVaultHandlerOptions = {}
const listCancellations = createSenderScopedRequestCancellations()
// Keep IPC and test deletion wired to this module's multi-host cache.
const aiVaultDeleteDeps = {
  invalidateMultiHostListCache: invalidateAiVaultHostLegCache
}

const resolveAiVaultSessionTitles = (
  args: AiVaultSessionTitlesArgs
): Promise<AiVaultSessionTitlesResult> =>
  resolveAiVaultSessionTitlesByHost(args, handlerOptions.resolveRuntimeAiVaultSessionTitles)

async function listAiVaultSessions(
  args?: AiVaultListArgs,
  options: { signal?: AbortSignal } = {}
): Promise<AiVaultListResult> {
  const executionHostScope = requestedExecutionHostScope(args?.executionHostScope)
  const hostScope: AiVaultScanHostScope =
    executionHostScope === 'all'
      ? { scope: executionHostScope, runtimeHosts: await getActiveRuntimeAiVaultHostInfosResult() }
      : { scope: executionHostScope }
  const parsedHost = parseRoutableExecutionHostId(executionHostScope)
  const dependency = await captureRuntimeAiVaultProjectionDependency(
    hostScope.scope === 'all'
      ? hostScope.runtimeHosts.hostInfos.map((host) => host.environmentId)
      : parsedHost?.kind === 'runtime'
        ? [parsedHost.environmentId]
        : [],
    handlerOptions.getUserDataPath
  )
  // Canonicalize workspace sets under the cap so equivalent scopes share a scan, and
  // key on none of them when the depth has no bound to narrow.
  const scopePaths = args?.scopePaths ?? []
  const scopeKey = (paths: readonly string[]): string =>
    JSON.stringify({
      scopePaths:
        paths.length <= AI_VAULT_SCOPE_PATHS_MAX_COUNT ? [...new Set(paths)].sort() : paths,
      executionHostScope,
      includeAntigravityIdeSessions: args?.includeAntigravityIdeSessions === true,
      ...(args?.scopeOnly === true ? { scopeOnly: true } : {})
    })
  const key = scopeKey(aiVaultAppliedScopePaths(args) ?? [])
  const depth = requestedAiVaultSessionDepth(args)
  const afterFingerprint = parsedHost?.kind === 'runtime' ? args?.afterFingerprint : undefined
  // The host query keys the scan that applies it. runtimeScanArgs never forwards it to a
  // runtime host, so one host is one scan per query-free answer — and the local leg's is
  // not: leaving the query out shared one query's filtered rows with another.
  const query = parsedHost?.kind === 'runtime' ? '' : aiVaultHostListQuery(args?.query ?? '')
  // An 'all' merge holds the local leg's filtered rows, so its outer entry is per query.
  // JSON, so a query can never be read as the text of a separator.
  const legKey = (scopeKeyValue: string): string => JSON.stringify({ key: scopeKeyValue, query })
  const poll = args?.background === true ? true : args?.wake === true ? 'wake' : undefined
  // Why: every renderer request carries its own cancellation signal, so
  // coalescing has to survive them — the coordinator hands all same-key callers
  // one scan and only aborts it once every one of them has cancelled.
  return scanCoordinator
    .run({
      // A person's list never joins an automatic refresh's scan, which an idle host refuses.
      key: JSON.stringify({
        key,
        query,
        depth,
        afterFingerprint,
        projection: dependency.key,
        poll
      }),
      force: args?.force,
      signal: options.signal,
      start: (scanSignal) => {
        if (executionHostScope === LOCAL_EXECUTION_HOST_ID) {
          return scanAiVaultSessionsByHostScope(args, hostScope, scanSignal, key, dependency)
        }
        return scanHostLegWithCache({
          cacheKey: legKey(key),
          dependency,
          // An unbounded leg answers every scope at every depth: store it without one.
          unboundedCacheKey: legKey(scopeKey([])),
          depth,
          scopePaths,
          force: args?.force === true,
          afterFingerprint,
          // Why always overwrite: a token the caller supplied itself names a list this leg never
          // sent, and letting it through would hand back a delta there is no basis to apply.
          scan: aiVaultLegSyncScan(args, executionHostScope, depth, (syncFrom) =>
            scanAiVaultSessionsByHostScope(
              { ...args, syncFromFingerprint: syncFrom?.fingerprint },
              hostScope,
              scanSignal,
              key,
              dependency
            )
          )
        })
      }
    })
    .finally(dependency.release)
}

async function scanAiVaultSessionsByHostScope(
  args: AiVaultListArgs | undefined,
  hostScope: AiVaultScanHostScope,
  signal?: AbortSignal,
  cacheKey = '',
  dependency?: AiVaultProjectionDependency
): Promise<AiVaultListResult> {
  const depth = requestedAiVaultSessionDepth(args)
  const scopePaths = args?.scopePaths ?? []
  if (hostScope.scope === LOCAL_EXECUTION_HOST_ID) {
    return scanLocalAiVaultSessionsAsIssue(args, signal)
  }
  if (hostScope.scope === 'all') {
    const { runtimeHosts } = hostScope
    const runtimeResults = runtimeHosts.issue ? [runtimeHosts.issue] : []
    const scannedResults = await Promise.all([
      scanLocalAiVaultSessionsAsIssue(args, signal),
      ...runtimeHosts.hostInfos.map((hostInfo) =>
        scanHostLegWithCache({
          cacheKey: `${cacheKey}|${hostInfo.executionHostId}`,
          dependency: dependency?.forHost(hostInfo.environmentId),
          depth,
          scopePaths,
          force: args?.force === true,
          scan: aiVaultLegSyncScan(args, hostInfo.executionHostId, depth, (syncFrom) =>
            scanRuntimeAiVaultSessions({
              hostInfo,
              scanner: handlerOptions.scanRuntimeAiVaultSessions,
              // "All hosts" is no person's ask of any one host, so it never wakes one.
              listArgs: withoutAllHostsWake(legListArgs(args, syncFrom)),
              options: {
                signal,
                timeoutMs: allHostsRuntimeScanTimeoutMs(hostInfo),
                drainTimeoutMs: allHostsRuntimeScanDrainMs(hostInfo)
              }
            })
          )
        })
      )
    ])
    return mergeAiVaultListResults(
      [...scannedResults, ...runtimeResults],
      args?.limit,
      args?.unlimited,
      scopePaths
    )
  }

  const executionHostScope = hostScope.scope
  const parsed = parseRoutableExecutionHostId(executionHostScope)
  if (parsed?.kind === 'runtime') {
    return scanRuntimeAiVaultSessions({
      hostInfo: {
        environmentId: parsed.environmentId,
        executionHostId: toRuntimeExecutionHostId(parsed.environmentId)
      },
      scanner: handlerOptions.scanRuntimeAiVaultSessions,
      listArgs: args,
      options: { signal, responseTimeoutMs: AI_VAULT_SINGLE_HOST_LIST_TIMEOUT_MS }
    })
  }

  const translate = getRuntimeDesktopSurface().translateNotification ?? englishTranslate
  return aiVaultScanIssueResult({
    executionHostId: executionHostScope,
    path: executionHostScope,
    message: translate(
      'auto.web.webPreloadApi.aiVaultUnavailableForHost',
      'Agent Session History is not available for this execution host.'
    )
  })
}

export async function getActiveRuntimeAiVaultHostInfosResult(): Promise<
  AiVaultHostDiscoveryResult<RuntimeAiVaultHostInfo>
> {
  const translate = getRuntimeDesktopSurface().translateNotification ?? englishTranslate
  return discoverAiVaultHosts(() => handlerOptions.getActiveRuntimeAiVaultHostInfos?.() ?? [], {
    path: 'runtime environments',
    fallbackMessage: translate(
      'aiVault.errors.runtimeHostsUnavailable',
      'Runtime hosts are unavailable.'
    )
  })
}

export function registerAiVaultHandlers(
  options: AiVaultHandlerOptions,
  ipc: IpcHandleRegistrar
): void {
  handlerOptions = options
  // Configure the same source/cache instance used by runtime RPC and headless serve.
  configureAiVaultSessionSources(options)
  ipc.handle('aiVault:listSessions', async (event, args?: AiVaultListArgs) => {
    const requestToken =
      typeof args?.requestToken === 'string' && args.requestToken.length <= 128
        ? args.requestToken
        : undefined
    const controller = listCancellations.begin(event, requestToken)
    try {
      await handlerOptions.ensureStructuredSessionOwnership?.()
      const result = await listAiVaultSessions(args, { signal: controller?.signal })
      return projectStructuredAiVaultSessions(result, OPENS_EVERY_STRUCTURED_CHAT)
    } catch (error) {
      // Expected cancellation is a result so Electron does not log rejected IPC as an error.
      if (!isAiVaultScanCancelledError(error)) {
        throw error
      }
      return cancelledAiVaultListResult()
    } finally {
      listCancellations.finish(event, requestToken, controller)
    }
  })
  ipc.handle(
    'aiVault:resolveSessionTitles',
    (_event, args: AiVaultSessionTitlesArgs): Promise<AiVaultSessionTitlesResult> =>
      resolveAiVaultSessionTitles(args)
  )
  ipc.handle(
    'aiVault:cancelListSessions',
    (event, args: { requestToken?: string } | undefined): void => {
      if (typeof args?.requestToken === 'string' && args.requestToken.length <= 128) {
        listCancellations.cancel(event, args.requestToken)
      }
    }
  )
  registerAiVaultResumeHandler(options, ipc, invalidateAiVaultHostLegCache)
  ipc.handle(
    'aiVault:listSubagentSessions',
    (_event, args?: AiVaultSubagentListArgs): Promise<AiVaultSubagentListResult> =>
      listAiVaultSubagentSessions(args)
  )
  ipc.handle('aiVault:getFirstUserPrompt', (_event, args?: AiVaultFirstUserPromptArgs) =>
    handleAiVaultGetFirstUserPrompt(args)
  )
  registerAiVaultDeleteHandler(aiVaultDeleteDeps, ipc, options)
  registerAiVaultScanProgressBroadcast(
    ipc,
    options.broadcastScanProgress ?? (() => {}),
    options.broadcastScanPartialSessions
  )
}

// fork-comment-ok: "All hosts" is no person's ask of any one host, so a merged scan never wakes a runtime host.
function withoutAllHostsWake(args: AiVaultListArgs | undefined): AiVaultListArgs | undefined {
  return args ? { ...args, wake: undefined } : undefined
}

function resetAiVaultCacheForTests(): void {
  resetAiVaultHostLegCacheForTests()
  resetAiVaultHostLegSyncForTests()
  scanCoordinator = createAiVaultListScanCoordinator()
  handlerOptions = {}
  // Keep tests isolated from the shared local-leg cache.
  resetAiVaultSessionListCacheForTests()
}

export const _internals = {
  listAiVaultSessions,
  resolveAiVaultSessionTitles,
  listAiVaultSubagentSessions,
  deleteAiVaultSession: (args?: AiVaultDeleteSessionArgs) =>
    deleteAiVaultSession(args, aiVaultDeleteDeps),
  resetAiVaultCacheForTests
}

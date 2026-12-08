/* eslint-disable max-lines -- Why: upstream-owned file from the 2026-12 sync (upstream e7e41da89 has 305 lines, budget 400); the fork's delta takes it to 401. Exempted rather than split, per LOCAL-PATCHES.md section local(lint). */
import { createAiVaultScanCancelledError } from '../scan-lifecycle/ai-vault-scan-cancellation'
import type { AiVaultSearchStatus } from '../../../shared/ai-vault/search/ai-vault-search-types'
import { withinSessionSearchDeadline } from '../../ai-vault-search/session-search-request-deadline'
import type { SessionSearchIndexerOptions } from '../../ai-vault-search/indexing/session-search-indexer-options'
import type {
  AiVaultListResult,
  AiVaultSession
} from '../../../shared/ai-vault/contracts/ai-vault-types'
import { aiVaultScanLimit } from '../../../shared/ai-vault/scanning/ai-vault-session-depth'
import { LOCAL_EXECUTION_HOST_ID } from '../../../shared/execution-host/execution-host'
import { getSessionParseCacheEntry } from '../parse-cache/session-parse-cache-store'
import { unavailableSessionSearchStatus } from '../../../shared/ai-vault/search/ai-vault-search-unavailable-status'
import { parseAiVaultSearchRequest } from '../../../shared/ai-vault/search/ai-vault-search-request-parse'
import { SessionSearchInstance } from '../../ai-vault-search/session-search-instance'
import { SessionSearchDirectStore } from '../../ai-vault-search/storage/session-search-direct-store'
import {
  sameSessionSearchRoots,
  type SessionSearchScanRoots
} from '../../ai-vault-search/discovery/session-search-scan-roots'
import { isSqliteAvailable } from '../../sqlite/sync-database'
import { unionScopedSessions } from '../listing/session-list-results'
import type {
  AiVaultServiceRequest,
  AiVaultServiceResultValue,
  AiVaultServiceScanOptions,
  AiVaultSessionSearchInit
} from './session-scanner-service-protocol'

type SearchOperation = Extract<
  AiVaultServiceRequest,
  { operation: 'searchSessions' | 'searchStatus' | 'searchReconcile' | 'searchClear' }
>

// Wait for the fast recent-files cold catch-up pass (usually <60ms even at 30k files) before querying.
const COLD_SEARCH_CATCHUP_BUDGET_MS = 2_000

export type SessionScannerSearchStateEvent = {
  idle: boolean
  status: AiVaultSearchStatus
  epoch: number
}

/**
 * Preview turns the metadata tier does not store, from the parse cache when it
 * still holds them.
 *
 * Previews are conversation text, so they are not part of the metadata tier; but
 * this process already keeps the last few thousand decoded sessions in memory
 * (and on disk between launches) for its own reuse, so reading them back is a map
 * lookup rather than a transcript read. A row whose entry has aged out renders
 * without previews until something opens that one session — reading it here
 * would put back the cost this whole path exists to remove.
 */
function withCachedPreviews(session: AiVaultSession): AiVaultSession {
  const cached = getSessionParseCacheEntry(session.filePath)?.session
  if (!cached || cached.previewMessages.length === 0) {
    return session
  }
  return {
    ...session,
    previewMessages: cached.previewMessages,
    ...(cached.previewMessagesTruncated ? { previewMessagesTruncated: true } : {}),
    ...(cached.lastUserPrompt ? { lastUserPrompt: cached.lastUserPrompt } : {})
  }
}

/**
 * The scanner-service child's half of session search.
 *
 * Why the child and not the parent: the transcript reader runs here, so the
 * index consumer has to as well — one process reads a transcript once and both
 * the session list and the index see that read. Main, the CLI and a remote
 * server never open the database; they ask over this protocol.
 */
export class SessionScannerServiceSearch {
  private transition = Promise.resolve()
  private applying = 0
  private enabled = false
  private epoch = 0
  private activeEpoch = 0
  private initialSweepActive = false
  private coldCatchupPending = false
  private coldCatchupTimedOut = false
  private instance: SessionSearchInstance | null = null
  private databasePath: string | null = null
  private roots: SessionSearchScanRoots | null = null

  constructor(
    private readonly resolveRoots?: SessionSearchIndexerOptions['resolveRoots'],
    private readonly onSearchState?: (event: SessionScannerSearchStateEvent) => void
  ) {}

  get isIdle(): boolean {
    return this.applying === 0 && !(this.instance?.isPassing ?? false)
  }

  apply(init: AiVaultSessionSearchInit): Promise<void> {
    const epoch = init.epoch ?? ++this.epoch
    this.epoch = epoch
    // The metadata tier has no off switch: an installed search service is an enabled one.
    this.enabled = true
    this.applying++
    const operation = this.transition.then(() => this.applySettings(init, epoch))
    this.transition = operation
      .catch((error: unknown) => {
        console.warn('[ai-vault-search]', error)
        if (this.epoch === epoch) {
          this.initialSweepActive = false
          this.coldCatchupPending = false
          this.coldCatchupTimedOut = false
          this.onSearchState?.({
            idle: true,
            status: { ...unavailableSessionSearchStatus(), enabled: true },
            epoch
          })
        }
      })
      .finally(() => {
        this.applying--
      })
    return this.transition
  }

  private async applySettings(init: AiVaultSessionSearchInit, epoch: number): Promise<void> {
    if (!isSqliteAvailable()) {
      if (this.epoch === epoch) {
        this.onSearchState?.({
          idle: true,
          status: { ...unavailableSessionSearchStatus(), enabled: true },
          epoch
        })
      }
      return
    }
    if (this.instance && this.databasePath !== init.databasePath) {
      await this.closeInstance()
    }
    if (this.instance && this.roots && !sameSessionSearchRoots(this.roots, init.roots)) {
      // Refresh fallback roots for callers without a resolver.
      await this.closeInstance()
    }
    this.databasePath = init.databasePath
    this.roots = init.roots
    this.instance ??= new SessionSearchInstance({
      databasePath: init.databasePath,
      roots: init.roots,
      resolveRoots: this.resolveRoots,
      recentBeforeInitialSweep: true,
      createStore: ({ databasePath, onError, onInvalidated }) =>
        new SessionSearchDirectStore(databasePath, onError, onInvalidated),
      onPassStarted: (status) => {
        if (this.activeEpoch === this.epoch) {
          this.onSearchState?.({ idle: false, status, epoch: this.activeEpoch })
        }
      },
      onStatusSettled: (status) => {
        if (status.lastSweepCompletedAt !== null) {
          this.initialSweepActive = false
        }
        this.coldCatchupPending = false
        this.coldCatchupTimedOut = false
        if (this.activeEpoch === this.epoch) {
          this.onSearchState?.({
            idle: isSessionSearchStatusSettled(status),
            status,
            epoch: this.activeEpoch
          })
        }
      }
    })
    this.activeEpoch = epoch
    this.initialSweepActive = true
    this.coldCatchupPending = true
    this.coldCatchupTimedOut = false
    await this.instance.apply(init.settings)
    if (!this.instance.running && this.epoch === epoch) {
      this.initialSweepActive = false
      this.coldCatchupPending = false
      this.coldCatchupTimedOut = false
      this.onSearchState?.({
        idle: true,
        status: { ...unavailableSessionSearchStatus(), enabled: true },
        epoch
      })
    }
  }

  handles(request: AiVaultServiceRequest): request is SearchOperation {
    return (
      request.operation === 'searchSessions' ||
      request.operation === 'searchStatus' ||
      request.operation === 'searchReconcile' ||
      request.operation === 'searchClear'
    )
  }

  async execute(
    request: SearchOperation,
    signal?: AbortSignal
  ): Promise<AiVaultServiceResultValue> {
    const instance = this.instance
    if (request.operation === 'searchStatus') {
      if (!this.enabled) {
        return { operation: 'searchStatus', value: unavailableSessionSearchStatus() }
      }
      if (instance) {
        return {
          operation: 'searchStatus',
          value: { ...(await instance.status()), enabled: true }
        }
      }
      return {
        operation: 'searchStatus',
        value: {
          ...unavailableSessionSearchStatus(),
          enabled: true,
          ...(this.applying > 0 ? { phase: 'indexing', messagesIndexed: 0 } : {})
        }
      }
    }
    if (request.operation === 'searchReconcile') {
      await withinSessionSearchDeadline(
        this.transition.then(() =>
          this.instance?.reconcile(signal, { joinInitialSweep: this.initialSweepActive })
        ),
        signal
      )
      return { operation: 'searchReconcile', value: null }
    }
    if (request.operation === 'searchClear') {
      if (!instance && !this.applying) {
        throw new Error('Agent Session History search is not available.')
      }
      await withinSessionSearchDeadline(
        this.transition.then(() => {
          if (!this.instance) {
            throw new Error('Agent Session History search is not available.')
          }
          return this.instance.clear(signal)
        }),
        signal
      )
      // Emit idle:false before result so FIFO IPC order overrides any pre-clear idle:true message.
      if (this.enabled && this.activeEpoch === this.epoch) {
        this.onSearchState?.({
          idle: false,
          status: (await this.instance?.status()) ?? unavailableSessionSearchStatus(),
          epoch: this.activeEpoch
        })
      }
      return { operation: 'searchClear', value: null }
    }
    if (this.enabled && (this.applying > 0 || !this.instance)) {
      await withinSessionSearchDeadline(this.transition, signal)
    }
    const liveInstance = this.instance
    if (!this.enabled) {
      return { operation: 'searchSessions', value: { kind: 'unavailable', reason: 'disabled' } }
    }
    if (!liveInstance) {
      return { operation: 'searchSessions', value: { kind: 'unavailable', reason: 'not-ready' } }
    }
    let catchupTimedOut = this.coldCatchupPending && this.coldCatchupTimedOut
    if (this.coldCatchupPending && !this.coldCatchupTimedOut) {
      const caughtUp = await awaitColdSearchCatchup(
        liveInstance.coldCatchupSettled(),
        COLD_SEARCH_CATCHUP_BUDGET_MS,
        signal
      )
      if (!caughtUp && this.coldCatchupPending) {
        this.coldCatchupTimedOut = true
        catchupTimedOut = true
      }
    }
    const value = await liveInstance.search(
      parseAiVaultSearchRequest(request.request),
      request.hostScope,
      signal
    )
    return {
      operation: 'searchSessions',
      value:
        catchupTimedOut && value.kind === 'results'
          ? { ...value, truncated: { ...value.truncated, freshness: true } }
          : value
    }
  }

  /**
   * This host's session list from the index, or null when the caller must fall
   * back to the scanner (no index here, or none has finished a pass yet).
   *
   * `refresh` runs a bounded recent pass first. Once the list is served from the
   * index that is what a forced refresh has to mean — a session that just
   * started, or the refresh control — and the pass reads only transcripts whose
   * stat moved, so it is cheap in the common case and capped by the pass
   * deadline in the worst one. A refused reconciliation is a stale list, not a
   * failed read, which is why it is swallowed.
   */
  async listSessions(
    options: AiVaultServiceScanOptions,
    refresh: boolean,
    query?: string
  ): Promise<AiVaultListResult | null> {
    const instance = this.instance
    if (!instance) {
      return null
    }
    if (refresh) {
      await instance.reconcile().catch(() => undefined)
    }
    const limit = aiVaultScanLimit(options)
    const scopePaths = options.scopePaths ?? []
    const page = (paths: readonly string[]) => ({
      limit,
      scopePaths: paths,
      executionHostId: options.executionHostId ?? LOCAL_EXECUTION_HOST_ID,
      ...(query ? { query } : {})
    })
    // The unscoped page comes first: a scope widens it, never replaces it, and an
    // unbounded page already holds every scope's rows.
    const unbounded = !Number.isFinite(limit)
    const scoped = scopePaths.length > 0 && !unbounded
    // One request, so both pages pass the same warm-up gate in one reader turn.
    const pages = await instance.listSessions(scoped ? [page([]), page(scopePaths)] : [page([])])
    if (pages === null) {
      return null
    }
    // The union the scanner applies.
    const sessions = unionScopedSessions(pages[0].sessions, pages[1]?.sessions ?? [])
    return {
      sessions: sessions.map(withCachedPreviews),
      issues: [],
      scannedAt: new Date().toISOString()
    }
  }

  close(): Promise<void> {
    return (this.transition = this.transition.then(() => this.closeInstance()))
  }

  private async closeInstance(): Promise<void> {
    this.initialSweepActive = false
    this.coldCatchupPending = false
    this.coldCatchupTimedOut = false
    const retired = this.instance?.close()
    this.instance = null
    this.databasePath = null
    this.roots = null
    await retired
  }

  /** Drop index rows the caller has proven gone, so a delete is not a ghost row
   *  until the next pass happens to notice the file is missing. */
  forgetSources(paths: readonly string[]): void {
    this.instance?.forgetSources(paths)
  }
}

export function isSessionSearchStatusSettled(status: AiVaultSearchStatus): boolean {
  return (
    status.enabled &&
    status.filesDue === 0 &&
    status.lastSweepCompletedAt !== null &&
    (status.phase === 'current' || status.phase === 'degraded')
  )
}

function awaitColdSearchCatchup(
  settled: Promise<void>,
  budgetMs: number,
  signal?: AbortSignal
): Promise<boolean> {
  if (signal?.aborted) {
    return Promise.reject(createAiVaultScanCancelledError())
  }
  return new Promise<boolean>((resolve, reject) => {
    let done = false
    const finish = (result: boolean, error?: Error): void => {
      if (done) {
        return
      }
      done = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      if (error) {
        reject(error)
      } else {
        resolve(result)
      }
    }
    const onAbort = (): void => finish(false, createAiVaultScanCancelledError())
    const timer = setTimeout(() => finish(false), budgetMs)
    timer.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })
    void settled.then(
      () => finish(true),
      () => finish(true)
    )
  })
}

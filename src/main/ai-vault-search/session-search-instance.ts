import { withinSessionSearchDeadline } from './session-search-request-deadline'
import type {
  AiVaultSearchRequest,
  AiVaultSearchResponse,
  AiVaultSearchStatus
} from '../../shared/ai-vault/search/ai-vault-search-types'
import { unavailableSessionSearchStatus } from '../../shared/ai-vault/search/ai-vault-search-unavailable-status'
import type { AiVaultSearchSettings } from '../../shared/ai-vault/search/ai-vault-search-settings'
import { SessionSearchIndexer } from './indexing/session-search-indexer'
import { SessionSearchReaders } from './worker/session-search-readers'
import { sessionSearchHistoryCutoffMs } from './session-search-retention-policy'
import { removeSessionSearchDatabaseAsync } from './storage/session-search-database-removal'
import type { SessionSearchScanRoots } from './discovery/session-search-scan-roots'
import type {
  SessionSearchIndexerOptions,
  SessionSearchStoreFactory
} from './indexing/session-search-indexer-options'
import type { SessionSearchHostScope } from './session-search-service'
import type { IndexedSessionList, IndexedSessionListArgs } from './session-search-list'

export type SessionSearchInstanceOptions = {
  databasePath: string
  roots: SessionSearchScanRoots
  resolveRoots?: SessionSearchIndexerOptions['resolveRoots']
  onError?: (error: unknown) => void
  reconcileIntervalMs?: number
  createStore?: SessionSearchStoreFactory
  recentBeforeInitialSweep?: boolean
  onPassStarted?: (status: AiVaultSearchStatus) => void
  onStatusSettled?: (status: AiVaultSearchStatus) => void
}
type LiveIndex = {
  indexer: SessionSearchIndexer
  readers: SessionSearchReaders
}

/** Replace the writer and readers together, awaiting their exits before reopening or unlinking. */
export class SessionSearchInstance {
  private live: LiveIndex | null = null
  private settings: AiVaultSearchSettings = { contentEnabled: false, historyDays: null }
  private transition: Promise<void> | null = null
  /** An index has been configured for this host; only closing keeps it from having one. */
  private applied = false
  private readonly onError: (error: unknown) => void
  constructor(private readonly options: SessionSearchInstanceOptions) {
    this.onError = options.onError ?? ((error) => console.warn('[ai-vault-search]', error))
  }
  get running(): boolean {
    return this.live !== null
  }
  get isPassing(): boolean {
    return this.live?.indexer.isPassing ?? false
  }
  apply(next: AiVaultSearchSettings): Promise<void> {
    this.settings = next
    this.applied = true
    return this.queue(next, false).catch(() => undefined)
  }
  clear(signal?: AbortSignal): Promise<void> {
    return withinSessionSearchDeadline(this.queue(this.settings, true), signal)
  }
  close(): Promise<void> {
    return this.trackTransition((this.transition ?? Promise.resolve()).then(() => this.closeLive()))
  }
  private trackTransition(operation: Promise<void>): Promise<void> {
    const pending = operation.catch(this.onError).finally(() => {
      if (this.transition === pending) {
        this.transition = null
      }
    })
    this.transition = pending
    return pending
  }
  private queue(settings: AiVaultSearchSettings, clear: boolean): Promise<void> {
    const old = this.live
    this.live = null
    old?.indexer.close()
    const retired = old
      ? Promise.all([old.indexer.retired(), old.readers.close()])
      : Promise.resolve()
    const operation = (this.transition ?? Promise.resolve()).then(async () => {
      await retired
      await this.closeLive()
      if (clear) {
        await removeSessionSearchDatabaseAsync(this.options.databasePath)
      }
      const indexer = new SessionSearchIndexer({
        ...this.options,
        historyDays: settings.historyDays,
        contentEnabled: settings.contentEnabled,
        onPassStarted: () => {
          if (this.live?.indexer === indexer && this.options.onPassStarted) {
            this.options.onPassStarted({
              enabled: true,
              ...indexer.status(),
              generation: indexer.generation()
            })
          }
        },
        onPassSettled: () => {
          if (this.live?.indexer === indexer && this.options.onStatusSettled) {
            this.options.onStatusSettled({
              enabled: true,
              ...indexer.status(),
              generation: indexer.generation()
            })
          }
        }
      })
      try {
        await indexer.initialize()
      } catch (error) {
        indexer.close()
        await indexer.retired()
        throw error
      }
      const cutoff = sessionSearchHistoryCutoffMs(settings.historyDays, Date.now())
      const readers = new SessionSearchReaders(this.options.databasePath, cutoff)
      this.live = { indexer, readers }
      void indexer.start().catch(this.onError)
    })
    this.trackTransition(operation)
    return operation
  }
  async search(
    request: AiVaultSearchRequest,
    scope?: SessionSearchHostScope,
    signal?: AbortSignal
  ): Promise<AiVaultSearchResponse> {
    const live = this.live
    if (!live) {
      // Consent and readiness are the host's, not the scope's — and the metadata
      // tier is always on wherever an index can exist, so an absent instance is a
      // host that cannot hold one or one still constructing, never a consent
      // decision.
      return { kind: 'unavailable', reason: 'not-ready' }
    }
    const response = await live.readers.query(request, scope, signal)
    if (!response.result) {
      throw new Error('Could not search sessions')
    }
    return response.result
  }
  async status(): Promise<AiVaultSearchStatus> {
    const live = this.live
    if (!live) {
      return {
        ...unavailableSessionSearchStatus(),
        enabled: this.applied,
        ...(this.applied && this.transition ? { phase: 'indexing', messagesIndexed: 0 } : {})
      }
    }
    return {
      enabled: true,
      contentEnabled: this.settings.contentEnabled,
      ...live.indexer.status(),
      generation: live.indexer.generation()
    }
  }
  reconcile(signal?: AbortSignal, options?: { joinInitialSweep?: boolean }): Promise<void> {
    return withinSessionSearchDeadline(
      (this.transition ?? Promise.resolve()).then(() =>
        this.live?.indexer.reconcile({
          full: true,
          joinInFlightFull: options?.joinInitialSweep
        })
      ),
      signal
    )
  }
  async settled(): Promise<void> {
    await this.transition
    await this.live?.indexer.settled()
  }

  /**
   * Agent Session History's list, from the metadata tier, or null when this host
   * cannot answer from it yet.
   *
   * Null is the warm-up rule: an index that has never completed a pass must not
   * render as an empty history, so the caller falls back to the scanner until one
   * has. The gate is the completed sweep and not `filesIndexed > 0`, because a
   * host with no sessions never indexes a file and would otherwise be stranded on
   * the scanner for good.
   */
  async listSessions(lists: IndexedSessionListArgs[]): Promise<IndexedSessionList[] | null> {
    const live = this.live
    if (!live || live.indexer.status().lastSweepCompletedAt === null) {
      return null
    }
    return live.readers.list(lists).catch((error: unknown) => {
      this.onError(error)
      return null
    })
  }

  /**
   * Drop sources the caller has proven gone. A delete must not appear to have
   * failed until the next pass notices the file is missing.
   */
  forgetSources(paths: readonly string[]): void {
    this.live?.indexer.forgetSources(paths)
  }
  async coldCatchupSettled(): Promise<void> {
    await this.transition
    await this.live?.indexer.coldCatchupSettled()
  }
  private async closeLive(): Promise<void> {
    const live = this.live
    this.live = null
    if (!live) {
      return
    }
    live.indexer.close()
    await Promise.all([live.indexer.retired(), live.readers.close()])
  }
}

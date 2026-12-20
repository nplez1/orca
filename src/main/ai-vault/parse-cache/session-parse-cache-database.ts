/* eslint-disable max-lines -- Why: upstream-owned and at its own budget; the fork's persisted-format version rides inside it, and splitting costs a permanent sync hunk. */
// Scanner-owned per-transcript rows persist changes without rewriting or capping the full working set.
import { isSqliteCorruption } from '../../sqlite/sqlite-read-failure'
import { hardenSqliteDatabaseFiles } from '../../sqlite/harden-database-files'
import { SqliteIdleShrinkTimer } from '../../sqlite/row-cache/sqlite-idle-shrink-timer'
import type SyncDatabase from '../../sqlite/sync-database'
import {
  openVersionedCacheDatabase,
  removeVersionedCacheDatabase
} from '../../sqlite/versioned-cache-database'
import type {
  PersistedSessionParseCacheEntry,
  SessionScopeCwdLookup,
  SessionScopeCwdStamp
} from './session-parse-cache-store'
import { readScopeCwdRows, writeScopeCwdRows } from './session-scope-cwds-table'
import { ensureSideTables } from './session-resume-points-table'
import {
  parsePersistedSessionParseCacheRow,
  serializeSessionDependencies
} from './session-parse-cache-row'
import { activeParseCacheTrace, traceUnscopedParseCacheError } from './session-parse-cache-trace'

import {
  SESSION_PARSE_CACHE_REPAIR_SQL,
  SESSION_PARSE_CACHE_SCHEMA_SQL,
  SESSION_PARSE_CACHE_SCHEMA_VERSION
} from './session-parse-cache-schema'

export { SESSION_PARSE_CACHE_SCHEMA_VERSION }

/**
 * Bump when a parser fix has to reach transcripts that are already cached.
 *
 * Why a second constant: the schema version discards the whole database, which is the right size for a
 * row-layout change and far too much for a parser fix. Because a row is matched on path + mtime + size,
 * a finished transcript never looks stale again — so without this, a fix reaches only transcripts that
 * change afterwards, and only if someone remembered to bump the schema by hand.
 */
export const SESSION_PARSE_PARSER_VERSION = 3
const PARSER_VERSION_KEY = 'parser_version'

// Rows hold transcript-derived preview text; keep the directory user-only.
const PRIVATE_DIRECTORY_MODE = 0o700
// A ~2.3 KB row fills most of a 4 KB page; 8 KB pages fit three.
const PAGE_SIZE = 8192

export class SessionParseCacheDatabase {
  private db: SyncDatabase | null
  private recovered = false
  /** True when a newer build's parser stamped this file: its rows are read, never extended. */
  private rowsFromNewerParser: boolean
  private readonly idleShrink = new SqliteIdleShrinkTimer()

  constructor(private readonly path: string) {
    this.db = openDatabase(path)
    this.rowsFromNewerParser = this.run(rowsBelongToNewerParser, false)
    this.idleShrink.schedule(() => this.db)
  }

  read(path: string): PersistedSessionParseCacheEntry | undefined {
    return this.run(
      (db) => {
        const row = db
          .prepare(
            'SELECT mtime_ms, size_bytes, platform, sidecar, session, skipped_records FROM rows WHERE path = ?'
          )
          .get(path)
        if (row === undefined) {
          return undefined
        }
        const entry = parsePersistedSessionParseCacheRow([
          path,
          {
            mtimeMs: row.mtime_ms,
            sizeBytes: row.size_bytes,
            platform: row.platform,
            sidecar: typeof row.sidecar === 'string' ? JSON.parse(row.sidecar) : undefined,
            session: typeof row.session === 'string' ? JSON.parse(row.session) : undefined,
            skippedRecords:
              typeof row.skipped_records === 'string' ? JSON.parse(row.skipped_records) : undefined
          }
        ])
        return entry?.[1]
      },
      undefined,
      1
    )
  }

  /** Read parse and scope cwds without decoding cached sessions. */
  readScopeCwds(paths: readonly string[]) {
    const parsed = this.run((db) => readScopeCwdRows(db, paths, 'parsed'), undefined, paths.length)
    const read = this.run((db) => readScopeCwdRows(db, paths, 'read'), undefined, paths.length)
    const found = parsed ?? new Map<string, SessionScopeCwdLookup>()
    for (const [path, row] of read ?? []) {
      found.set(path, { ...found.get(path), ...row })
    }
    return { found, parsed: parsed !== undefined, read: read !== undefined }
  }

  writeScopeCwds(rows: readonly [string, SessionScopeCwdStamp][], seenAt: number): void {
    this.run((db) => writeScopeCwdRows(db, rows, seenAt), undefined, rows.length)
  }

  /** One transaction; callers chunk for event-loop fairness, and keepExisting preserves stored rows. */
  write(
    rows: readonly [string, PersistedSessionParseCacheEntry][],
    seenAt: number,
    keepExisting = false
  ): boolean {
    // Why nothing is written over a newer build's rows: this build's parser output would be trusted by
    // that build on the next upgrade, because the stamp it reads would still be its own — and a row is
    // only re-derived when the transcript changes, which for a finished one is never.
    if (this.rowsFromNewerParser) {
      return false
    }
    return this.run(
      (db) => {
        const insert = db.prepare(
          `INSERT OR ${keepExisting ? 'IGNORE' : 'REPLACE'} INTO rows(path, mtime_ms, size_bytes, platform, sidecar, session, skipped_records, seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        return this.inWriteTransaction(db, () => {
          for (const [path, entry] of rows) {
            insert.run(
              path,
              entry.mtimeMs,
              entry.sizeBytes,
              entry.platform,
              serializeSessionDependencies(entry),
              JSON.stringify(entry.session),
              JSON.stringify(entry.skippedRecords ?? []),
              seenAt
            )
          }
          return true
        })
      },
      false,
      rows.length
    )
  }

  delete(path: string): void {
    this.run(
      (db) =>
        this.inWriteTransaction(db, () => {
          db.prepare('DELETE FROM rows WHERE path = ?').run(path)
          db.prepare('DELETE FROM scope_cwds WHERE path = ?').run(path)
        }),
      undefined,
      1
    )
  }

  /** Return stale paths oldest first so successive batches make progress. */
  pathsSeenBefore(cutoff: number, limit: number, excludeGlob: string): string[] {
    return this.run(
      (db) =>
        db
          .prepare(
            // Paths are unique per table, so each table's oldest `limit` rows hold every path of
            // the combined oldest `limit`; this bounds grouping to one batch, not all stale rows.
            `SELECT path FROM (
               SELECT path, seen_at FROM (SELECT path, seen_at FROM rows
                 WHERE seen_at < ?1 AND path NOT GLOB ?2 ORDER BY seen_at LIMIT ?3)
               UNION ALL
               SELECT path, seen_at FROM (SELECT path, seen_at FROM scope_cwds
                 WHERE seen_at < ?1 AND path NOT GLOB ?2 ORDER BY seen_at LIMIT ?3)
             ) GROUP BY path ORDER BY MIN(seen_at) LIMIT ?3`
          )
          .all(cutoff, excludeGlob, limit)
          .flatMap((row) => (typeof row.path === 'string' ? [row.path] : [])),
      []
    )
  }

  deleteSeenBefore(cutoff: number, glob: string): boolean {
    return this.run(
      (db) =>
        this.inWriteTransaction(db, () => {
          let deleted = false
          for (const table of ['rows', 'scope_cwds']) {
            if (
              Number(
                db
                  .prepare(`DELETE FROM ${table} WHERE seen_at < ? AND path GLOB ?`)
                  .run(cutoff, glob).changes
              ) > 0
            ) {
              deleted = true
            }
          }
          return deleted
        }),
      false
    )
  }

  // Recheck age in each statement so a concurrent refresh wins over old stat results.
  applyTranscriptChecks(missing: string[], present: string[], cutoff: number): void {
    if (missing.length === 0 && present.length === 0) {
      return
    }
    const seenAt = Date.now()
    const missingJson = missing.length > 0 ? JSON.stringify(missing) : null
    const presentJson = present.length > 0 ? JSON.stringify(present) : null
    this.run(
      (db) =>
        this.inWriteTransaction(db, () => {
          for (const table of ['rows', 'scope_cwds']) {
            if (missingJson !== null) {
              db.prepare(
                `DELETE FROM ${table} WHERE path IN (SELECT value FROM json_each(?)) AND seen_at < ?`
              ).run(missingJson, cutoff)
            }
            if (presentJson !== null) {
              db.prepare(
                `UPDATE ${table} SET seen_at = ? WHERE path IN (SELECT value FROM json_each(?)) AND seen_at < ?`
              ).run(seenAt, presentJson, cutoff)
            }
          }
        }),
      undefined,
      missing.length + present.length
    )
  }

  private inWriteTransaction<T>(db: SyncDatabase, body: () => T): T {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = body()
      db.exec('COMMIT')
      return result
    } catch (error) {
      if (db.isTransaction) {
        db.exec('ROLLBACK')
      }
      throw error
    }
  }

  reclaimSpace(): void {
    this.run((db) => db.pragma('incremental_vacuum'), undefined)
  }

  get isOpen(): boolean {
    return this.db !== null
  }

  shrinkMemory(): void {
    if (this.db !== null) {
      this.idleShrink.schedule(() => this.db, 0)
    }
  }

  close(): void {
    this.idleShrink.clear()
    const db = this.db
    this.db = null
    try {
      db?.close()
    } catch {}
  }

  sql<T>(operation: (db: SyncDatabase) => T, fallback: T): T {
    return this.run(operation, fallback, 1)
  }
  // Failures return misses; rebuild corruption once, then disable the database if corruption recurs.
  private run<T>(operation: (db: SyncDatabase) => T, fallback: T, rowAttempts = 0): T {
    const db = this.db
    if (db === null) {
      return fallback
    }
    const trace = activeParseCacheTrace()
    const startedAt = trace ? performance.now() : 0
    try {
      return operation(db)
    } catch (error) {
      if (trace) {
        trace.errors++
        trace.firstError ??= error instanceof Error ? error : String(error)
      } else {
        traceUnscopedParseCacheError(error)
      }
      console.debug('[ai-vault] session parse cache database failed', error)
      if (isSqliteCorruption(error)) {
        this.close()
        if (!this.recovered) {
          this.recovered = true
          try {
            removeVersionedCacheDatabase(this.path)
            this.db = openDatabase(this.path)
            // The rebuilt file carries this build's stamp, so the rows are this build's own again.
            this.rowsFromNewerParser = false
          } catch (reopenError) {
            console.debug('[ai-vault] session parse cache database stays off', reopenError)
          }
        }
      }
      return fallback
    } finally {
      if (trace) {
        trace.operations++
        trace.rowAttempts += rowAttempts
        trace.sqliteMs += performance.now() - startedAt
      }
      if (this.db !== null) {
        this.idleShrink.schedule(() => this.db)
      }
    }
  }
}

function openDatabase(path: string): SyncDatabase {
  const db = openVersionedCacheDatabase(path, {
    version: SESSION_PARSE_CACHE_SCHEMA_VERSION,
    sql: `${SESSION_PARSE_CACHE_SCHEMA_SQL}${SESSION_PARSE_CACHE_REPAIR_SQL}`,
    directoryMode: PRIVATE_DIRECTORY_MODE,
    pageSize: PAGE_SIZE,
    afterSchema: (db) => {
      ensureSideTables(db)
      dropRowsFromAnotherParser(db)
    }
  })
  hardenSqliteDatabaseFiles(path)
  return db
}

// Scope cwds are kept: they carry their own version and are not a transcript parse.
function dropRowsFromAnotherParser(db: SyncDatabase): void {
  const stored = db.prepare('SELECT value FROM meta WHERE key = ?').get(PARSER_VERSION_KEY)?.value
  const current = String(SESSION_PARSE_PARSER_VERSION)
  if (stored === current) {
    return
  }
  // Why only an older stamp drops the rows: see `rowsBelongToNewerParser`, which keeps a newer build's
  // rows and stops this build from adding to them.
  if (rowsBelongToNewerParser(db)) {
    return
  }
  db.exec('DELETE FROM rows')
  db.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run(
    PARSER_VERSION_KEY,
    current
  )
}

/** Whether the stamp in this file came from a parser newer than this build's. */
function rowsBelongToNewerParser(db: SyncDatabase): boolean {
  const stored = db.prepare('SELECT value FROM meta WHERE key = ?').get(PARSER_VERSION_KEY)?.value
  return typeof stored === 'string' && Number(stored) > SESSION_PARSE_PARSER_VERSION
}

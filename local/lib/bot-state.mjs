// The bot system's shared on-disk state: one root, the global hold flag, and the primitives every script
// in the layer needs — a mutex, a lease-bearing record, an append-only log and a heartbeat.
//
// Why a lease rather than a lock file somebody must delete: the process that took it can die, and a record
// cleaned up only by the thing that died strands the item it was holding forever. A lease carries an
// expiry, so a crash costs one lease and never one issue.
//
// Why every steal is *verified*: stat-then-rename is not one operation. Two callers that both read a stale
// lock can have the second rename away the fresh lock the first just created, leaving two holders — the
// one failure this file exists to prevent. So a steal renames the record aside and then checks the token
// it moved against the token it judged stale. A mismatch means the record was re-created in between: it
// is moved back and the caller stands down. Only one holder can ever pass that check.
//
// Why a corrupt record throws instead of reading as absent: `hold.json` that cannot be parsed would
// otherwise mean "not held", a claim that cannot be parsed "unclaimed", and a ledger that cannot be parsed
// "nothing spent". Every one of those fails open on the brake. Only a missing file is absent; anything
// else refuses, which is the direction a spend cap has to fail in.
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const STATE_ROOT_ENV = 'ORCA_BOT_STATE_ROOT'

/** `orca-np`'s own home, not upstream's `~/.orca` — the fork has its own data directory. */
export function defaultStateRoot() {
  const fromEnv = process.env[STATE_ROOT_ENV]?.trim()
  return fromEnv || join(homedir(), '.orca-np', 'bot-system')
}

export function resolveStateRoot(flag) {
  return flag?.trim() || defaultStateRoot()
}

export function newToken() {
  return randomUUID()
}

// --- the global hold -------------------------------------------------------------------------------

/**
 * One flag, read by `dispatch-guard`, `loop-step` and `merge-if-ready` and set by Hermes. Pausing a bot
 * cannot stop a botless script, so the brake has to be data the scripts read rather than a bot's state.
 * It is read with the throwing reader on purpose: an unreadable brake is a refusal, not a free pass.
 */
export function holdPath(root) {
  return join(root, 'hold.json')
}

/** `null` means not held; the record itself carries who set it and why, because a silent brake is a bug. */
export function readHold(root) {
  const record = readRecord(holdPath(root))
  return record?.held === true ? record : null
}

export function setHold(root, { held, reason = '', by = '' }, now = Date.now()) {
  return writeRecord(holdPath(root), {
    held: held === true,
    reason,
    by,
    at: new Date(now).toISOString()
  })
}

// --- records ---------------------------------------------------------------------------------------

/** Missing is absent; anything else — a torn write, a bad edit, a permission error — is an error. */
export function readRecord(path) {
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') {
      return null
    }
    throw error
  }
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(`${path} is not valid JSON; refusing to read a corrupt record as an absent one`)
  }
}

/** The same read where an unparsable file has a defined meaning: leases judge it by age instead. */
export function readRecordIfParsable(path) {
  try {
    return readRecord(path)
  } catch {
    return null
  }
}

/** Renamed into place, so a reader never sees half a record. */
export function writeRecord(path, value) {
  mkdirSync(dirname(path), { recursive: true })
  const temp = `${path}.${randomUUID()}.tmp`
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`)
  renameSync(temp, path)
  return value
}

/** Exclusive create: `false` when someone else's record is already there, which is the claim's own test. */
export function createRecord(path, value) {
  mkdirSync(dirname(path), { recursive: true })
  try {
    writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx' })
    return true
  } catch (error) {
    if (error.code === 'EEXIST') {
      return false
    }
    throw error
  }
}

export function removeRecord(path) {
  rmSync(path, { force: true })
}

export function listRecords(dir) {
  try {
    return readdirSync(dir)
      .filter((name) => name.endsWith('.json'))
      .map((name) => join(dir, name))
  } catch (error) {
    if (error.code === 'ENOENT') {
      return []
    }
    throw error
  }
}

/**
 * A torn last line must not swallow the next row: without the guard, one crash mid-append silently eats
 * the following entry and the spend caps under-count.
 */
export function appendLine(path, value) {
  mkdirSync(dirname(path), { recursive: true })
  let prefix = ''
  try {
    const text = readFileSync(path, 'utf8')
    prefix = text && !text.endsWith('\n') ? '\n' : ''
  } catch (error) {
    if (error.code !== 'ENOENT') {
      throw error
    }
  }
  appendFileSync(path, `${prefix}${JSON.stringify(value)}\n`)
}

// --- leases ----------------------------------------------------------------------------------------

export function leaseExpiresAt(now, minutes) {
  return new Date(now + minutes * 60_000).toISOString()
}

export function leaseLiveAt(record, now) {
  const expires = Date.parse(record?.leaseExpiresAt ?? '')
  return Number.isFinite(expires) && expires > now
}

/**
 * Is the lease at `path` live? A record with an expiry is judged by it. A torn or hand-edited record has
 * no expiry to read, so it is judged by the file's age: a crash between create and write then costs at
 * most `tornMinutes`, where trusting the parse would hold the key forever.
 */
export function leaseState(path, { now = Date.now(), tornMinutes = 5 } = {}) {
  let stat
  try {
    stat = statSync(path)
  } catch (error) {
    if (error.code === 'ENOENT') {
      return { exists: false, live: false, record: null }
    }
    throw error
  }
  const record = readRecordIfParsable(path)
  if (leaseLiveAt(record, now)) {
    return { exists: true, live: true, record }
  }
  if (Number.isFinite(Date.parse(record?.leaseExpiresAt ?? ''))) {
    return { exists: true, live: false, record }
  }
  return {
    exists: true,
    live: Date.now() - stat.mtimeMs < tornMinutes * 60_000,
    record,
    torn: true
  }
}

/**
 * Take a lease, or answer `false` when a live one is there. The expired case renames the record aside and
 * keeps it only if the token it moved is the token it judged dead, so two callers racing one expired
 * lease cannot both end up holding it.
 */
export function takeLease(path, value, { now = Date.now(), tornMinutes } = {}) {
  const state = leaseState(path, { now, tornMinutes })
  if (state.live) {
    return false
  }
  if (!state.exists) {
    return createRecord(path, value)
  }
  const displaced = `${path}.steal.${randomUUID()}`
  try {
    renameSync(path, displaced)
  } catch {
    return false
  }
  if ((readRecordIfParsable(displaced)?.token ?? null) !== (state.record?.token ?? null)) {
    // The record was re-created between our judgement and the rename; hand it back and stand down.
    try {
      renameSync(displaced, path)
    } catch {
      rmSync(displaced, { force: true })
    }
    return false
  }
  rmSync(displaced, { force: true })
  return createRecord(path, value)
}

/** Fenced: a holder never removes a lease that has since been taken by somebody else. */
export function releaseLease(path, token) {
  const record = readRecordIfParsable(path)
  if (record?.token && token && record.token !== token) {
    return false
  }
  rmSync(path, { force: true })
  return true
}

// --- the mutex -------------------------------------------------------------------------------------

const OWNER_FILE = 'owner.json'
const LOCK_STALE_MS = 60_000
const LOCK_WAIT_MS = 20

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function lockOwner(lockDir) {
  return readRecordIfParsable(join(lockDir, OWNER_FILE))?.token ?? null
}

function tryCreateLock(lockDir, token) {
  mkdirSync(dirname(lockDir), { recursive: true })
  try {
    mkdirSync(lockDir)
  } catch (error) {
    if (error.code === 'EEXIST') {
      return false
    }
    throw error
  }
  // Written after the mkdir, so a crash in this window leaves an ownerless lock — which is judged stale
  // by its age like any other, rather than being trusted as a holder nobody can name.
  writeFileSync(
    join(lockDir, OWNER_FILE),
    `${JSON.stringify({ token, pid: process.pid, at: new Date().toISOString() })}\n`
  )
  return true
}

function releaseLock(lockDir, token) {
  if (lockOwner(lockDir) !== token) {
    // Displaced while we worked (machine sleep past the stale window): the new holder's lock is not ours
    // to delete, and deleting it would admit a third caller.
    return false
  }
  rmSync(lockDir, { recursive: true, force: true })
  return true
}

function stealStaleLock(lockDir, staleMs) {
  let stat
  try {
    stat = statSync(lockDir)
  } catch {
    return
  }
  if (Date.now() - stat.mtimeMs < staleMs) {
    return
  }
  const judgedToken = lockOwner(lockDir)
  const displaced = `${lockDir}.stale.${randomUUID()}`
  try {
    renameSync(lockDir, displaced)
  } catch {
    return
  }
  if (lockOwner(displaced) !== judgedToken) {
    try {
      renameSync(displaced, lockDir)
    } catch {
      rmSync(displaced, { recursive: true, force: true })
    }
    return
  }
  rmSync(displaced, { recursive: true, force: true })
}

/**
 * `run` receives `held()`, which a caller must check before its own write: a holder displaced past the
 * stale window keeps executing, and the one place that must not happen is the claim write.
 *
 * The wait budget is twice the stale window, so a crash inside the lock costs a wait and never the
 * `~48 s` refusal a shorter budget produces.
 */
export function withLock(
  lockDir,
  run,
  { staleMs = LOCK_STALE_MS, waitMs = LOCK_WAIT_MS, attempts = null } = {}
) {
  const token = newToken()
  const budget = attempts ?? Math.max(2, Math.ceil((staleMs * 2) / waitMs))
  for (let attempt = 0; attempt < budget; attempt += 1) {
    if (tryCreateLock(lockDir, token)) {
      try {
        return run({ token, held: () => lockOwner(lockDir) === token })
      } finally {
        releaseLock(lockDir, token)
      }
    }
    stealStaleLock(lockDir, staleMs)
    sleepSync(waitMs)
  }
  throw new Error(
    `could not take ${lockDir} within ${Math.round((budget * waitMs) / 1000)} s; another dispatch-guard holds it`
  )
}

// --- heartbeat -------------------------------------------------------------------------------------

/**
 * §3 fact 5: every completed run stamps a heartbeat a botless scanner watches, so "the precheck passed"
 * and "the precheck never ran" are distinguishable.
 */
export function heartbeatPath(root, script) {
  return join(root, 'heartbeats', `${script}.json`)
}

export function stampHeartbeat(root, { script, ok = true, detail = '' }, now = Date.now()) {
  return writeRecord(heartbeatPath(root, script), {
    script,
    at: new Date(now).toISOString(),
    ok,
    detail
  })
}

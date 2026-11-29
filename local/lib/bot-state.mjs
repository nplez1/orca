// The bot system's shared on-disk state: one root, the global hold flag, and the primitives every script
// in the layer needs — a mutex, a lease-bearing record, an append-only log and a heartbeat.
//
// Why a lease rather than a lock file somebody must delete: the process that took it can die, and a record
// cleaned up only by the thing that died strands the item it was holding forever. A lease carries an
// expiry, so a crash costs one lease and never one issue.
//
// Why every steal goes through a takeover directory: deciding a record is dead and deleting it are two
// operations, and two callers that both decide can both delete — the second removing the fresh record the
// first just created, leaving two holders. `mkdir` picks one thief, and the liveness judgement is re-made
// inside it, so only one caller is ever in the window.
//
// Why a corrupt record throws instead of reading as absent: a claim that cannot be parsed would otherwise
// mean "unclaimed", and a ledger "nothing spent" — every one of those fails open on a cap. Only a missing
// file is absent; anything else refuses. The brake differs in form only: `readHold` answers a torn or
// `null` hold as held instead of throwing, so the scripts that report the state still get to report it.
import {
  appendFileSync,
  linkSync,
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
 * Why `readHold` fails closed rather than throwing: a brake that refuses to parse must still brake, and a
 * reader that throws takes the scanner and the tick down before they report the state it was guarding.
 */
export function holdPath(root) {
  return join(root, 'hold.json')
}

/** What a brake nobody can read is: held, with the reason said out loud. */
const TORN_HOLD = { held: true, reason: 'the hold file is unreadable', source: 'unreadable' }

/**
 * `null` means not held: only an explicit `held: false` releases the brake, and a record without the field
 * holds. Why not `readRecord` and its throwing rule: a corrupt or `null` brake that threw would stop the
 * scanner and the tick before they report anything, and one that read as absent would release it.
 */
export function readHold(root) {
  const path = holdPath(root)
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') {
      return null
    }
    return TORN_HOLD
  }
  let record
  try {
    record = JSON.parse(text)
  } catch {
    return TORN_HOLD
  }
  if (record === null || typeof record !== 'object') {
    return TORN_HOLD
  }
  return record.held === false ? null : record
}

export function setHold(
  root,
  { held, reason = '', by = '', source = '', base = null },
  now = Date.now()
) {
  return writeRecord(holdPath(root), {
    held: held === true,
    reason,
    by,
    source: source || by,
    base,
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
  // Hard link, not `open(…, 'wx')` then write: that is two operations, and a crash between them leaves a file
  // that reads as corrupt forever — for a lease a key nobody can take, for a claim an issue nobody can
  // dispatch. The link is atomic and fails with EEXIST, which is the exclusion test itself.
  const temp = `${path}.${randomUUID()}.tmp`
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`)
  try {
    linkSync(temp, path)
    return true
  } catch (error) {
    if (error.code === 'EEXIST') {
      return false
    }
    throw error
  } finally {
    rmSync(temp, { force: true })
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
  // One thief at a time. Deciding a lease is dead and deleting it are two operations, so the decision is
  // re-made inside a takeover directory that `mkdir` grants to exactly one caller.
  const takeover = `${path}.takeover`
  if (!enterTakeover(takeover)) {
    return false
  }
  try {
    const judged = leaseState(path, { now, tornMinutes })
    if (judged.live || !judged.exists) {
      return false
    }
    rmSync(path, { force: true })
    return createRecord(path, value)
  } finally {
    rmSync(takeover, { recursive: true, force: true })
  }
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

/** Exactly one caller may be inside the stale window for one lock or lease at a time. */
function enterTakeover(takeover) {
  try {
    mkdirSync(takeover)
    return true
  } catch (error) {
    if (error.code !== 'EEXIST') {
      throw error
    }
    // A thief that died mid-takeover must not block the lane for ever.
    try {
      if (Date.now() - statSync(takeover).mtimeMs > LOCK_STALE_MS) {
        rmSync(takeover, { recursive: true, force: true })
      }
    } catch {
      // Another caller cleared it first, which is the outcome we wanted.
    }
    return false
  }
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
  const takeover = `${lockDir}.takeover`
  if (!enterTakeover(takeover)) {
    return
  }
  try {
    // Re-judged under the takeover: the holder we judged dead cannot refresh, and no other caller may delete.
    let again
    try {
      again = statSync(lockDir)
    } catch {
      return
    }
    if (Date.now() - again.mtimeMs < staleMs) {
      return
    }
    rmSync(lockDir, { recursive: true, force: true })
  } finally {
    rmSync(takeover, { recursive: true, force: true })
  }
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

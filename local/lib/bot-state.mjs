// The bot system's shared on-disk state: one root, the global hold flag, and the three primitives every
// script in the layer needs — an atomic mutex, a lease-bearing record, and an append-only log.
//
// Why a lease rather than a lock file that has to be deleted: the process that took it can die, and a
// record cleaned up only by the thing that died strands the item it was holding forever. A lease carries
// an expiry, so a crash costs one lease and never one issue. `idle` is the same idea for the mutex: a
// `mkdir` older than `LOCK_STALE_MS` is displaced by rename, so exactly one caller can reclaim it.
//
// Why the root is machine-wide and not in the repository: the caps it holds are spend caps for this
// machine, and a per-worktree directory would let two worktrees spend ten worker starts each. The hold
// flag is in the same place because it is the brake for the same layer (§9 "Global hold").
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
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

// --- the global hold -------------------------------------------------------------------------------

/**
 * One flag, read by `dispatch-guard`, `loop-step` and `merge-if-ready` and set by Hermes. Pausing a bot
 * cannot stop a botless script, so the brake has to be data the scripts read rather than a bot's state.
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

/**
 * A record written through `writeRecord` can never be read half-written: the bytes land in a temp file
 * and are renamed into place, so a truncated claim reads as no claim only if nothing was ever written.
 */
export function readRecord(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

let tempCounter = 0

function nextTempId() {
  tempCounter += 1
  return `${process.pid}.${tempCounter}`
}

export function writeRecord(path, value) {
  mkdirSync(dirname(path), { recursive: true })
  const temp = `${path}.${nextTempId()}.tmp`
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`)
  renameSync(temp, path)
  return value
}

/** Exclusive create: `false` when someone else's record is already there, which is the claim's whole test. */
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
  } catch {
    return []
  }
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
 * Take a lease, or answer `false` when a live one is there. `value.leaseExpiresAt` is what makes it live —
 * a lease record without that field is an expired one. An expired lease is displaced by rename and then
 * created exclusively: the rename admits one winner, and the exclusive create admits one as well, so two
 * callers racing an expired lease cannot both end up holding it.
 */
export function takeLease(path, value, { now = Date.now() } = {}) {
  mkdirSync(dirname(path), { recursive: true })
  const current = readRecord(path)
  if (!current) {
    return createRecord(path, value)
  }
  if (leaseLiveAt(current, now)) {
    return false
  }
  const displaced = `${path}.expired.${nextTempId()}.tmp`
  try {
    renameSync(path, displaced)
    rmSync(displaced, { force: true })
  } catch {
    return false
  }
  return createRecord(path, value)
}

// --- the mutex -------------------------------------------------------------------------------------

const LOCK_STALE_MS = 60_000
const LOCK_ATTEMPTS = 600
const LOCK_WAIT_MS = 20

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/**
 * `mkdir` is the primitive: it fails with EEXIST for every caller but one. A stale lock (its directory
 * older than `staleMs`) is moved aside by rename, which is atomic, so a crash inside the lock costs one
 * wait rather than a deadlock.
 */
export function withLock(
  lockDir,
  run,
  { staleMs = LOCK_STALE_MS, attempts = LOCK_ATTEMPTS, waitMs = LOCK_WAIT_MS } = {}
) {
  mkdirSync(dirname(lockDir), { recursive: true })
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      mkdirSync(lockDir)
    } catch (error) {
      if (error.code !== 'EEXIST') {
        throw error
      }
      displaceStaleLock(lockDir, staleMs)
      sleepSync(waitMs)
      continue
    }
    try {
      return run()
    } finally {
      rmSync(lockDir, { recursive: true, force: true })
    }
  }
  throw new Error(
    `could not take ${lockDir} after ${attempts} attempts; delete it if no other dispatch-guard is running`
  )
}

function displaceStaleLock(lockDir, staleMs) {
  let ageMs
  try {
    ageMs = Date.now() - statSync(lockDir).mtimeMs
  } catch {
    return
  }
  if (ageMs < staleMs) {
    return
  }
  const displaced = `${lockDir}.stale.${nextTempId()}`
  try {
    renameSync(lockDir, displaced)
    rmSync(displaced, { recursive: true, force: true })
  } catch {
    // Another caller moved it first, which is the outcome we wanted.
  }
}

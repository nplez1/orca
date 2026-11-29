// The outbox: whether a finding is mailed, and the record that decides it. The pure half (key, schedule,
// mail argv) lives in `finding-mail.mjs`; this is the state machine, and it is the part a reviewer has to be
// able to read in one sitting:
//
//   leased    a mail is in flight. A second producer stands down instead of double-mailing, and a sender
//             that dies holds the key for one lease and no longer.
//   sent      delivered, not yet recorded. Still eligible, so a turn that died between the mail and the item
//             loses nothing — exactly what ack-on-send loses.
//   acked     a bot has filed the item. Silent until something reopens it, so a persistent finding costs one
//             mail per backoff step rather than one per tick — what ack-on-action costs.
//
// Every write is a read-modify-write under the findings mutex that *preserves* `ackedAt`: a send that began
// before an ack and finished after it must not resurrect the finding.
import { spawnSync } from 'node:child_process'
import {
  listRecords,
  readRecordIfParsable,
  releaseLease,
  resolveStateRoot,
  takeLease,
  withLock,
  writeRecord,
  leaseExpiresAt
} from './bot-state.mjs'
import {
  BACKOFF,
  DEFAULT_ORCA_BIN,
  DEFAULT_TO,
  MAIL_TIMEOUT_MS,
  SEND_LEASE_MINUTES,
  backoffMinutes,
  decideSend,
  findingKey,
  findingLeasePath,
  findingMailArgs,
  findingRecordPath,
  findingsDir,
  nextEligibleAt
} from './finding-mail.mjs'
import { join } from 'node:path'

export function findingsMutex(root) {
  return join(findingsDir(root), '.mutex')
}

function baseRecord(finding, key, now) {
  return {
    key,
    kind: finding.kind,
    subject: finding.subject,
    summary: finding.summary ?? '',
    createdAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
    attempts: 0,
    lastSentAt: null,
    nextEligibleAt: null,
    ackedAt: null,
    ackedBy: '',
    item: null,
    reopenedAt: null,
    lastError: null
  }
}

/** The freshest payload wins, but an ack already on the record is never dropped. */
function merge(record, finding, now) {
  return {
    ...record,
    kind: finding.kind,
    subject: finding.subject,
    summary: finding.summary ?? record.summary,
    evidence: finding.evidence ?? record.evidence ?? null,
    suggestion: finding.suggestion ?? record.suggestion ?? null,
    updatedAt: new Date(now).toISOString()
  }
}

/**
 * Deliver one finding, or answer why not. The only side effect is the mail, so every caller (the CLI and
 * `dispatch-guard`) can stub the runner and assert the whole decision.
 */
export function deliverFinding(finding, options = {}) {
  const {
    root = resolveStateRoot(options.stateRoot),
    now = Date.now(),
    backoff = BACKOFF,
    maxAttempts = 0,
    leaseMinutes = SEND_LEASE_MINUTES,
    dryRun = false,
    program = DEFAULT_ORCA_BIN,
    to = DEFAULT_TO,
    runner = spawnSync
  } = options

  const key = findingKey(finding)
  const path = findingRecordPath(root, key)
  const record = merge(readRecordIfParsable(path) ?? baseRecord(finding, key, now), finding, now)
  const decision = decideSend(record, now, { backoff, maxAttempts })
  if (decision.action === 'skip') {
    return {
      key,
      action: 'skip',
      reason: decision.reason,
      delivered: false,
      nextEligibleAt: decision.nextEligibleAt,
      waitMinutes: decision.waitMinutes
    }
  }

  const argv = findingMailArgs(finding, { key, attempt: decision.attempt, to })
  if (dryRun) {
    return { key, action: 'send', attempt: decision.attempt, argv, delivered: false, dryRun: true }
  }

  const token = `${process.pid}-${now}-${decision.attempt}`
  if (
    !takeLease(
      findingLeasePath(root, key),
      { key, token, pid: process.pid, leaseExpiresAt: leaseExpiresAt(now, leaseMinutes) },
      { now }
    )
  ) {
    return { key, action: 'skip', reason: 'in-flight', delivered: false }
  }
  try {
    // Re-read under the lease: a producer that decided before another finished must not mail twice, and a
    // finding acked while we waited must not be sent at all.
    const current = readRecordIfParsable(path)
    const replay = decideSend(merge(current ?? record, finding, now), now, { backoff, maxAttempts })
    if (replay.action === 'skip') {
      return { key, action: 'skip', reason: replay.reason, delivered: false }
    }
    const result = runner(program, argv, { encoding: 'utf8', timeout: MAIL_TIMEOUT_MS })
    // The record write is under the findings mutex, so an ack that lands while the mail is in flight is not
    // overwritten by a read taken before it. The send itself is outside the lock on purpose: it spawns.
    return withLock(findingsMutex(root), () => {
      const latest = readRecordIfParsable(path) ?? current ?? record
      if (result?.error || result?.status !== 0) {
        const stderr = `${result?.stderr ?? ''}`.trim()
        const error = result?.error?.message ?? (stderr || `exit ${result?.status}`)
        writeRecord(path, {
          ...merge(latest, finding, now),
          // A failed mail consumes no attempt but still waits: a dead channel must not be hammered every tick.
          nextEligibleAt: new Date(now + backoffMinutes(1, backoff) * 60_000).toISOString(),
          lastError: error,
          updatedAt: new Date(now).toISOString()
        })
        return { key, action: 'send', attempt: replay.attempt, argv, delivered: false, error }
      }
      const sentAt = new Date(now).toISOString()
      const sent = {
        ...merge(latest, finding, now),
        ackedAt: latest.ackedAt ?? null,
        ackedBy: latest.ackedBy ?? '',
        item: latest.item ?? null,
        attempts: replay.attempt,
        lastSentAt: sentAt,
        nextEligibleAt: nextEligibleAt(sentAt, replay.attempt, backoff),
        lastError: null,
        updatedAt: sentAt
      }
      writeRecord(path, sent)
      return {
        key,
        action: 'send',
        attempt: replay.attempt,
        argv,
        delivered: true,
        nextEligibleAt: sent.nextEligibleAt
      }
    })
  } finally {
    releaseLease(findingLeasePath(root, key), token)
  }
}

/**
 * The ack a bot's turn makes once the finding is an item. It needs the item or a note: an ack with neither
 * claims something was recorded when nothing was, which is the silence this design exists to avoid. An ack
 * for a key nothing sent is recorded too — "noticed and resolved" must survive the producer noticing it again.
 */
export function ackFinding({
  root = resolveStateRoot(),
  key,
  item = null,
  by = '',
  note = '',
  now = Date.now()
} = {}) {
  if (!item && !note.trim()) {
    throw new Error('ack needs --item <n> or --note <text>: an ack is a record, not a dismissal')
  }
  return withLock(findingsMutex(root), () => {
    const path = findingRecordPath(root, key)
    const stored = readRecordIfParsable(path)
    const acked = {
      ...(stored ?? baseRecord({ kind: key, subject: '' }, key, now)),
      ackedAt: new Date(now).toISOString(),
      ackedBy: by,
      item: item ?? stored?.item ?? null,
      note: note || stored?.note || '',
      updatedAt: new Date(now).toISOString()
    }
    writeRecord(path, acked)
    return { action: 'acked', record: acked }
  })
}

/**
 * A dedupe key is per finding *type*, so a condition that was fixed and broke again is the same key and
 * would stay silent forever. Reopening is the explicit lever: the producer that knows the condition recurred,
 * or a bot whose item was closed and reopened, calls it.
 */
export function reopenFinding({
  root = resolveStateRoot(),
  key,
  reason = '',
  now = Date.now()
} = {}) {
  return withLock(findingsMutex(root), () => {
    const path = findingRecordPath(root, key)
    const stored = readRecordIfParsable(path)
    if (!stored) {
      return { action: 'nothing', reason: 'no-record' }
    }
    const reopened = {
      ...stored,
      ackedAt: null,
      ackedBy: '',
      item: null,
      attempts: 0,
      lastSentAt: null,
      nextEligibleAt: null,
      reopenedAt: new Date(now).toISOString(),
      reopenReason: reason,
      updatedAt: new Date(now).toISOString()
    }
    writeRecord(path, reopened)
    return { action: 'reopened', record: reopened }
  })
}

export function readOutbox(root) {
  return listRecords(findingsDir(root))
    .map((path) => readRecordIfParsable(path))
    .filter(Boolean)
    .sort((left, right) => String(left.key).localeCompare(String(right.key)))
}

// The middle design is three behaviours that only make sense together, so each is pinned separately and
// then once as a sequence: a lease so two producers cannot double-mail, an unacked record that stays
// eligible so a dead turn loses nothing, and a backoff so a persistent finding is not mailed every tick.
//
//   node --test local/finding-ack.test.mjs
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  BACKOFF,
  MAIL_TYPE,
  ackFinding,
  backoffMinutes,
  decideSend,
  deliverFinding,
  findingKey,
  findingLeasePath,
  findingMailArgs,
  findingRecordPath,
  nextEligibleAt
} from './finding-ack.mjs'
import { readRecord, takeLease } from './lib/bot-state.mjs'

const MINUTE = 60_000

function workspace() {
  const root = mkdtempSync(join(tmpdir(), 'orca-finding-ack-'))
  return { root, stateRoot: root }
}

/** A runner that records the argv it was given and answers success, so the mail is asserted not spawned. */
function recordingRunner(results = []) {
  const calls = []
  const runner = (program, args) => {
    calls.push({ program, args })
    const next = results.shift()
    return next ?? { status: 0, stdout: '', stderr: '' }
  }
  runner.calls = calls
  return runner
}

// --- the schedule -----------------------------------------------------------------------------------

test('backoff doubles from 15 minutes to a daily ceiling', () => {
  assert.deepEqual(
    [1, 2, 3, 4, 5, 6, 7, 8, 20].map((attempt) => backoffMinutes(attempt)),
    [15, 30, 60, 120, 240, 480, 960, 1440, 1440]
  )
})

test('the ceiling and the base are the only tunables', () => {
  assert.deepEqual(BACKOFF, { baseMinutes: 15, factor: 2, ceilingMinutes: 1440 })
  assert.equal(backoffMinutes(3, { baseMinutes: 5, factor: 3, ceilingMinutes: 60 }), 45)
  assert.equal(backoffMinutes(9, { baseMinutes: 5, factor: 3, ceilingMinutes: 60 }), 60)
})

test('the next attempt is the last send plus the interval for the attempts already made', () => {
  const sent = '2026-11-29T00:00:00.000Z'
  assert.equal(nextEligibleAt(sent, 1), '2026-11-29T00:15:00.000Z')
  assert.equal(nextEligibleAt(sent, 2), '2026-11-29T00:30:00.000Z')
  assert.equal(nextEligibleAt(sent, 3), '2026-11-29T01:00:00.000Z')
})

test('a fresh finding sends at once; a sent one waits out its backoff', () => {
  const now = Date.parse('2026-11-29T00:00:00.000Z')
  assert.deepEqual(decideSend(null, now), { action: 'send', attempt: 1, delayMinutes: 0 })

  const sent = { attempts: 1, nextEligibleAt: new Date(now + 15 * MINUTE).toISOString() }
  assert.deepEqual(decideSend(sent, now + MINUTE), {
    action: 'skip',
    reason: 'backoff',
    nextEligibleAt: sent.nextEligibleAt,
    waitMinutes: 14
  })
  assert.deepEqual(decideSend(sent, now + 16 * MINUTE), {
    action: 'send',
    attempt: 2,
    delayMinutes: 15
  })
})

test('an acked finding is never sent again', () => {
  const decision = decideSend({ attempts: 3, ackedAt: '2026-11-29T00:00:00.000Z' })
  assert.deepEqual(decision, { action: 'skip', reason: 'acked' })
})

test('a configured attempt ceiling stops a finding that is never acked', () => {
  const record = { attempts: 4, nextEligibleAt: '2026-11-29T00:00:00.000Z' }
  assert.equal(
    decideSend(record, Date.parse('2026-11-30T00:00:00.000Z'), { maxAttempts: 4 }).reason,
    'exhausted'
  )
})

// --- the key ----------------------------------------------------------------------------------------

test('one key per finding type: the same kind and subject is the same finding', () => {
  const key = findingKey({ kind: 'gate-red', subject: 'PR 1234' })
  assert.equal(key, 'gate-red:pr-1234')
  assert.equal(findingKey({ kind: ' Gate-Red ', subject: 'pr   1234' }), key)
  assert.notEqual(findingKey({ kind: 'ci-red', subject: 'pr 1234' }), key)
  assert.throws(() => findingKey({ kind: 'gate-red' }), /kind and a subject/)
})

test('two different keys never share a record file', () => {
  const root = mkdtempSync(join(tmpdir(), 'orca-finding-ack-'))
  assert.notEqual(
    findingRecordPath(root, 'gate-red:pr-1234'),
    findingRecordPath(root, 'ci-red:pr-1234')
  )
})

// --- send, lease, backoff, ack ----------------------------------------------------------------------

test('one mail, then silence, then one more after the backoff — nothing is lost and nothing spams', () => {
  const { root, stateRoot } = workspace()
  const runner = recordingRunner()
  const finding = { kind: 'gate-red', subject: 'pr-1234', summary: 'lint failed' }
  const now = Date.parse('2026-11-29T00:00:00.000Z')

  const first = deliverFinding(finding, { root, stateRoot, now, runner })
  assert.equal(first.delivered, true)
  assert.equal(first.attempt, 1)
  assert.equal(runner.calls.length, 1)
  assert.equal(first.nextEligibleAt, new Date(now + 15 * MINUTE).toISOString())

  // The turn died after the mail: unacked, so it is not lost — it is simply not due yet.
  const duringBackoff = deliverFinding(finding, { root, stateRoot, now: now + 5 * MINUTE, runner })
  assert.deepEqual([duringBackoff.action, duringBackoff.reason], ['skip', 'backoff'])
  assert.equal(runner.calls.length, 1, 'no second mail inside the backoff')

  const retried = deliverFinding(
    { ...finding, summary: 'lint still failing' },
    { root, stateRoot, now: now + 16 * MINUTE, runner }
  )
  assert.equal(retried.delivered, true)
  assert.equal(retried.attempt, 2)
  assert.equal(runner.calls.length, 2)
  assert.equal(retried.nextEligibleAt, new Date(now + 16 * MINUTE + 30 * MINUTE).toISOString())

  // Now a bot records the item and acks: the finding is closed for good.
  ackFinding({ root, key: first.key, item: 57 })
  const afterAck = deliverFinding(finding, { root, stateRoot, now: now + 4 * 3600_000, runner })
  assert.deepEqual([afterAck.action, afterAck.reason], ['skip', 'acked'])
  assert.equal(runner.calls.length, 2)
})

test('the mail is a status to the one dispatcher, never a question', () => {
  const args = findingMailArgs(
    { kind: 'gate-red', subject: 'pr-1234', summary: 'x' },
    { key: 'gate-red:pr-1234' }
  )
  assert.deepEqual(args.slice(0, 7), [
    'orchestration',
    'send',
    '--to',
    'bot:workflow-monitor',
    '--type',
    MAIL_TYPE,
    '--subject'
  ])
  assert.equal(args[5], 'status')
  assert.match(args.at(-1), /gate-red:pr-1234/)
  assert.match(args.at(-1), /ack --key gate-red:pr-1234/)
})

test('two producers noticing the same finding at once send one mail', () => {
  const { root, stateRoot } = workspace()
  const now = Date.parse('2026-11-29T00:00:00.000Z')
  const key = findingKey({ kind: 'gate-red', subject: 'pr-1234' })
  // A live lease is what a producer mid-mail holds; the second producer must stand down, not mail twice.
  assert.equal(
    takeLease(
      findingLeasePath(root, key),
      { key, leaseExpiresAt: new Date(now + MINUTE).toISOString() },
      { now }
    ),
    true
  )
  const runner = recordingRunner()
  const skipped = deliverFinding(
    { kind: 'gate-red', subject: 'pr-1234', summary: 'x' },
    { root, stateRoot, now, runner }
  )
  assert.deepEqual([skipped.action, skipped.reason], ['skip', 'in-flight'])
  assert.equal(runner.calls.length, 0)
})

test('a sender that dies holds the key for one lease and no longer', () => {
  const { root, stateRoot } = workspace()
  const now = Date.parse('2026-11-29T00:00:00.000Z')
  const key = findingKey({ kind: 'gate-red', subject: 'pr-1234' })
  const path = findingLeasePath(root, key)
  const expired = new Date(now + MINUTE).toISOString()
  assert.equal(takeLease(path, { key, leaseExpiresAt: expired }, { now }), true)
  // The process died here: the record was never written, and nothing will delete the lease.
  assert.equal(takeLease(path, { key, leaseExpiresAt: expired }, { now: now + 30_000 }), false)

  const runner = recordingRunner()
  const sent = deliverFinding(
    { kind: 'gate-red', subject: 'pr-1234', summary: 'x' },
    { root, stateRoot, now: now + 2 * MINUTE, runner }
  )
  assert.equal(sent.delivered, true, 'an expired lease is a retry, not a lost finding')
  assert.equal(runner.calls.length, 1)
})

test('a failed mail consumes no attempt, waits one base interval, and stays loud', () => {
  const { root, stateRoot } = workspace()
  const now = Date.parse('2026-11-29T00:00:00.000Z')
  const runner = recordingRunner([{ status: 1, stderr: 'orca-np: not signed in' }])
  const failed = deliverFinding(
    { kind: 'gate-red', subject: 'pr-1234', summary: 'x' },
    { root, stateRoot, now, runner }
  )
  assert.equal(failed.delivered, false)
  assert.match(failed.error, /not signed in/)

  const record = readRecord(findingRecordPath(root, failed.key))
  assert.equal(record.attempts, 0, 'a mail that never arrived is not an attempt')
  assert.equal(record.nextEligibleAt, new Date(now + 15 * MINUTE).toISOString())
  assert.match(record.lastError, /not signed in/)
})

test('the dry run reports the mail it would send and records nothing', () => {
  const { root, stateRoot } = workspace()
  const dry = deliverFinding(
    { kind: 'gate-red', subject: 'pr-1234', summary: 'x' },
    { root, stateRoot, dryRun: true }
  )
  assert.equal(dry.delivered, false)
  assert.equal(dry.dryRun, true)
  assert.equal(readRecord(findingRecordPath(root, dry.key)), null)
})

test('an ack for a key nothing sent still suppresses the finding it describes', () => {
  const { root } = workspace()
  ackFinding({
    root,
    key: 'gate-red:pr-1234',
    by: 'workflow-monitor',
    note: 'fixed before the tick'
  })
  const runner = recordingRunner()
  const skipped = deliverFinding(
    { kind: 'gate-red', subject: 'pr-1234', summary: 'x' },
    { root, stateRoot: root, runner }
  )
  assert.deepEqual([skipped.action, skipped.reason], ['skip', 'acked'])
  assert.equal(runner.calls.length, 0)
})

test('the record holds what a bot needs to act, and is readable from disk', () => {
  const { root, stateRoot } = workspace()
  const runner = recordingRunner()
  const sent = deliverFinding(
    {
      kind: 'refusal:concurrency-cap',
      subject: 'issue-9',
      summary: 'waits: 2 workers are already running',
      evidence: { liveClaims: 2, caps: { concurrent: 2 } }
    },
    { root, stateRoot, runner }
  )
  const record = JSON.parse(readFileSync(findingRecordPath(root, sent.key), 'utf8'))
  assert.equal(record.key, 'refusal:concurrency-cap:issue-9')
  assert.equal(record.attempts, 1)
  assert.deepEqual(record.evidence, { liveClaims: 2, caps: { concurrent: 2 } })
})

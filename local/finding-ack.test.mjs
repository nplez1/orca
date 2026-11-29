// The middle design is three behaviours that only make sense together, so each is pinned separately and then
// once as a sequence: a lease so two producers cannot double-mail, an unacked record that stays eligible so a
// dead turn loses nothing, and a backoff so a persistent finding is not mailed every tick. The first review
// found the failed-mail path, the ack lost to a concurrent send, and the permanent ack; each has a test here.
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
  nextEligibleAt,
  readOutbox,
  reopenFinding
} from './finding-ack.mjs'
import { readRecord, takeLease } from './lib/bot-state.mjs'

const MINUTE = 60_000

function workspace() {
  const root = mkdtempSync(join(tmpdir(), 'orca-finding-ack-'))
  return { root, stateRoot: root }
}

/** A runner that records the argv it was given and answers what the caller asks, so no mail is spawned. */
function recordingRunner(results = []) {
  const calls = []
  const runner = (program, args) => {
    calls.push({ program, args })
    return results.shift() ?? { status: 0, stdout: '', stderr: '' }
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

test('a first mail that failed waits its interval instead of being retried every tick', () => {
  const now = Date.parse('2026-11-29T00:00:00.000Z')
  const failed = { attempts: 0, nextEligibleAt: new Date(now + 15 * MINUTE).toISOString() }
  assert.deepEqual(
    [decideSend(failed, now).action, decideSend(failed, now).reason],
    ['skip', 'backoff']
  )
  assert.equal(decideSend(failed, now + 16 * MINUTE).action, 'send')
})

test('an acked finding is never sent again', () => {
  assert.deepEqual(decideSend({ attempts: 3, ackedAt: '2026-11-29T00:00:00.000Z' }), {
    action: 'skip',
    reason: 'acked'
  })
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

  ackFinding({ root, key: first.key, item: 57 })
  const afterAck = deliverFinding(finding, { root, stateRoot, now: now + 4 * 3600_000, runner })
  assert.deepEqual([afterAck.action, afterAck.reason], ['skip', 'acked'])
  assert.equal(runner.calls.length, 2)
})

test('the mail is a status to the one dispatcher, never a question', () => {
  const args = findingMailArgs(
    { kind: 'gate-red', subject: 'pr-1234', summary: 'x' },
    {
      key: 'gate-red:pr-1234'
    }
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

  // The point of the field: the next tick does not hammer a dead channel.
  const again = deliverFinding(
    { kind: 'gate-red', subject: 'pr-1234', summary: 'x' },
    { root, stateRoot, now: now + 2 * MINUTE, runner }
  )
  assert.deepEqual([again.action, again.reason], ['skip', 'backoff'])
  assert.equal(runner.calls.length, 1)
})

test('an ack that lands while a mail is in flight survives the send', () => {
  const { root, stateRoot } = workspace()
  const now = Date.parse('2026-11-29T00:00:00.000Z')
  const key = findingKey({ kind: 'gate-red', subject: 'pr-1234' })
  // The runner is the concurrency: a bot's turn acks while the mail is being delivered.
  const runner = () => {
    ackFinding({ root, key, item: 57 })
    return { status: 0, stdout: '', stderr: '' }
  }
  const sent = deliverFinding(
    { kind: 'gate-red', subject: 'pr-1234', summary: 'x' },
    { root, stateRoot, now, runner }
  )
  assert.equal(sent.delivered, true)
  const record = readRecord(findingRecordPath(root, key))
  assert.ok(record.ackedAt, 'the ack was not overwritten by the send record')
  assert.equal(record.item, 57)
  assert.deepEqual(
    [
      deliverFinding(
        { kind: 'gate-red', subject: 'pr-1234', summary: 'x' },
        { root, stateRoot, now: now + 3600_000, runner }
      ).reason
    ],
    ['acked']
  )
})

test('a finding acked before a producer gets its lease is not sent at all', () => {
  const { root, stateRoot } = workspace()
  const now = Date.parse('2026-11-29T00:00:00.000Z')
  const key = findingKey({ kind: 'refusal:held', subject: 'issue-42' })
  ackFinding({ root, key, note: 'hold released before the tick' })
  const runner = recordingRunner()
  const skipped = deliverFinding(
    { kind: 'refusal:held', subject: 'issue-42', summary: 'x' },
    { root, stateRoot, now, runner }
  )
  assert.deepEqual([skipped.action, skipped.reason], ['skip', 'acked'])
  assert.equal(runner.calls.length, 0)
})

test('reopening an acked finding lets it mail again, which a fixed-then-broken key needs', () => {
  const { root, stateRoot } = workspace()
  const now = Date.parse('2026-11-29T00:00:00.000Z')
  const finding = { kind: 'gate-red', subject: 'pr-1234', summary: 'lint failed' }
  const runner = recordingRunner()
  const first = deliverFinding(finding, { root, stateRoot, now, runner })
  ackFinding({ root, key: first.key, item: 57 })
  assert.equal(reopenFinding({ root, key: first.key, reason: 'red again' }).action, 'reopened')

  const again = deliverFinding(finding, { root, stateRoot, now: now + MINUTE, runner })
  assert.equal(again.delivered, true, 'the reopened key is sent like a first attempt')
  assert.equal(again.attempt, 1)
  assert.equal(runner.calls.length, 2)
})

test('an ack is a record, not a dismissal: it needs the item or a note', () => {
  const { root } = workspace()
  assert.throws(() => ackFinding({ root, key: 'gate-red:pr-1234' }), /needs --item .* or --note/)
  assert.equal(
    ackFinding({ root, key: 'gate-red:pr-1234', note: 'duplicate of PR 1200' }).action,
    'acked'
  )
  assert.equal(readOutbox(root).length, 1)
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

// The claim is the whole point of `dispatch-guard`, so it is tested where it can actually go wrong: two
// callers that arrive at once (a label event and the `auto-issues` poll), each of the §10 caps exactly at
// its boundary, and a claim whose worker died before releasing it.
//
//   node --test local/dispatch-guard.test.mjs
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import {
  CANARY_LABEL,
  DISPATCH_CAPS,
  PIPELINE_STAMP,
  STARTS_WINDOW_MS,
  bodyDigest,
  claimIssue,
  claimPath,
  decideDispatch,
  dispatchTemplate,
  dispositionFor,
  fillSpawnCommand,
  liveClaimRecords,
  readLedger,
  refusalReport,
  releaseClaim,
  snapshotPath,
  startsSince,
  turnsTaken
} from './dispatch-guard.mjs'
import { readHold, readRecord, setHold } from './lib/bot-state.mjs'

const CLI = resolve(import.meta.dirname, 'dispatch-guard.mjs')

function workspace() {
  const root = mkdtempSync(join(tmpdir(), 'orca-dispatch-guard-'))
  return { root, bodyFile: join(root, 'body.md') }
}

/** One dispatch, with the clock injected: every cap is a comparison against `now`. */
function claim(root, overrides = {}) {
  const { issue = 42, labels = ['agent:auto'], body = 'do the thing', ...rest } = overrides
  return claimIssue({ root, issue, labels, title: 'a title', body, ...rest })
}

// --- the caps, at their boundaries -----------------------------------------------------------------

test('the shipped caps are §10 numbers', () => {
  assert.deepEqual(DISPATCH_CAPS, { concurrent: 2, turnsPerItem: 8, startsPerDay: 10 })
})

test('concurrent workers: the third is refused, the second is not', () => {
  const base = { labels: ['agent:auto'], claim: null, turnsTaken: 0, startsToday: 0 }
  assert.equal(decideDispatch({ ...base, liveClaims: 1 }).action, 'claimed')
  assert.equal(decideDispatch({ ...base, liveClaims: 2 }).reason, 'concurrency-cap')
})

test('per-item turns: the ninth is refused, the eighth is not', () => {
  const base = { labels: ['agent:auto'], claim: null, liveClaims: 0, startsToday: 0 }
  assert.equal(decideDispatch({ ...base, turnsTaken: 7 }).action, 'claimed')
  assert.equal(decideDispatch({ ...base, turnsTaken: 8 }).reason, 'turn-cap')
})

test('worker starts per day: the eleventh is refused, the tenth is not', () => {
  const base = { labels: ['agent:auto'], claim: null, liveClaims: 0, turnsTaken: 0 }
  assert.equal(decideDispatch({ ...base, startsToday: 9 }).action, 'claimed')
  assert.equal(decideDispatch({ ...base, startsToday: 10 }).reason, 'daily-cap')
})

test('a daily ceiling of 10 is a rolling 24 h window, not a calendar day', () => {
  const now = Date.parse('2026-11-29T00:30:00.000Z')
  const ledger = [
    { issue: 1, startedAt: new Date(now - 23 * 3600_000).toISOString() },
    { issue: 2, startedAt: new Date(now - 25 * 3600_000).toISOString() }
  ]
  assert.equal(startsSince(ledger, now - STARTS_WINDOW_MS), 1)
})

test('the global hold outranks everything else', () => {
  const decision = decideDispatch({
    labels: ['agent:auto'],
    held: true,
    claim: null,
    liveClaims: 0,
    turnsTaken: 0,
    startsToday: 0
  })
  assert.deepEqual([decision.action, decision.reason], ['refuse', 'held'])
})

test('a live claim is the race normal outcome: nothing to do, not a refusal', () => {
  const now = Date.parse('2026-11-29T00:00:00.000Z')
  const claim = { claimId: 'a', leaseExpiresAt: new Date(now + 60_000).toISOString() }
  assert.equal(decideDispatch({ labels: ['agent:auto'], claim, now }).action, 'nothing')
})

// --- dispositions and provenance --------------------------------------------------------------------

test('an issue disposition comes from its label, and pr-only wins when both are present', () => {
  assert.equal(dispositionFor(['agent:auto']), 'auto')
  assert.equal(dispositionFor(['agent:pr']), 'pr-only')
  assert.equal(dispositionFor(['agent:auto', 'agent:pr']), 'pr-only')
  assert.equal(dispositionFor(['agent:auto', CANARY_LABEL]), 'auto')
  assert.equal(dispositionFor(['bug']), null)
})

test('a pipeline-stamped issue may not ask for auto, but pr-only and the canary are allowed', () => {
  const stamped = true
  const decision = (labels) => decideDispatch({ labels, stamped, claim: null })
  assert.deepEqual(
    [decision(['agent:auto']).action, decision(['agent:auto']).reason],
    ['refuse', 'pipeline-stamped-auto']
  )
  assert.equal(decision(['agent:pr']).action, 'claimed')
  assert.equal(decision(['agent:auto', CANARY_LABEL]).action, 'claimed')
})

test('a stamped body is refused through the store too, and the refusal is a reportable finding', () => {
  const { root } = workspace()
  const refused = claim(root, { body: `chore: tidy\n\n${PIPELINE_STAMP}` })
  assert.deepEqual([refused.action, refused.reason], ['refuse', 'pipeline-stamped-auto'])
  assert.equal(liveClaimRecords(root, Date.now()).length, 0)

  const finding = refusalReport('pipeline-stamped-auto', {
    issue: 42,
    caps: DISPATCH_CAPS,
    measured: {}
  })
  assert.equal(finding.kind, 'refusal:pipeline-stamped-auto')
  assert.equal(finding.subject, 'issue-42')
  assert.ok(finding.evidence.options.length > 0, 'a stop carries its options as data')
})

test('every cap refusal maps to stop cause 4 with options', () => {
  for (const reason of ['turn-cap', 'concurrency-cap', 'daily-cap']) {
    const finding = refusalReport(reason, { issue: 7, caps: DISPATCH_CAPS, measured: {} })
    assert.equal(finding.kind, `refusal:${reason}`)
    assert.ok(finding.evidence.options.length >= 2, `${reason} needs ways out`)
  }
})

test('an unknown label is refused rather than defaulted to auto', () => {
  const { root } = workspace()
  const refused = claim(root, { labels: ['bug'] })
  assert.deepEqual([refused.action, refused.reason], ['refuse', 'unknown-label'])
})

// --- the claim, the snapshot and the lease ---------------------------------------------------------

test('one claim per issue: the second caller is told there is nothing to do', () => {
  const { root } = workspace()
  const first = claim(root)
  assert.equal(first.action, 'claimed')
  assert.equal(first.claim.attempt, 1)

  const second = claim(root, { body: 'do the thing' })
  assert.equal(second.action, 'nothing')
  assert.equal(second.reason, 'already-claimed')
  assert.equal(second.claim.claimId, first.claim.claimId)
  assert.equal(readLedger(root).length, 1, 'the loser spends no worker start')
})

test('a label event and a poll dispatching at the same moment: exactly one wins', async () => {
  const { root, bodyFile } = workspace()
  writeFileSync(bodyFile, 'snapshotted body\n')
  const args = [
    'claim',
    '--issue',
    '7',
    '--label',
    'agent:auto',
    '--body-file',
    bodyFile,
    '--json',
    '--no-mail',
    '--state-root',
    root
  ]

  const runOnce = () =>
    new Promise((done) => {
      const child = spawn(process.execPath, [CLI, ...args], { encoding: 'utf8' })
      let stdout = ''
      child.stdout.on('data', (chunk) => {
        stdout += chunk
      })
      child.on('close', (code) => done({ code, json: parseJson(stdout) }))
    })

  const outcomes = await Promise.all([runOnce(), runOnce()])
  const winners = outcomes.filter((outcome) => outcome.code === 0)
  assert.equal(winners.length, 1, `exactly one caller claims: ${JSON.stringify(outcomes)}`)
  assert.equal(winners[0].json.claimed, true)
  const loser = outcomes.find((outcome) => outcome.code !== 0)
  assert.equal(loser.code, 3)
  assert.equal(loser.json.reason, 'already-claimed')

  assert.equal(readLedger(root).length, 1)
  assert.equal(liveClaimRecords(root, Date.now()).length, 1)
})

test('an expired lease makes the issue dispatchable again instead of stranding it', () => {
  const { root } = workspace()
  const now = Date.parse('2026-11-29T00:00:00.000Z')
  const first = claim(root, { now, leaseMinutes: 60 })
  assert.equal(first.action, 'claimed')

  // Still inside the lease: the item is not stranded, it is held.
  assert.equal(claim(root, { now: now + 59 * 60_000 }).action, 'nothing')

  const reclaimed = claim(root, { now: now + 61 * 60_000 })
  assert.equal(reclaimed.action, 'claimed')
  assert.equal(reclaimed.claim.attempt, 2)
  assert.equal(reclaimed.claim.history.at(-1).claimId, first.claim.claimId)
  assert.equal(reclaimed.claim.history.at(-1).outcome, 'lease-expired')
})

test('the snapshot is taken once: an edited body needs a new label event', () => {
  const { root } = workspace()
  const now = Date.parse('2026-11-29T00:00:00.000Z')
  claim(root, { now, body: 'original text', leaseMinutes: 1 })
  const stored = readRecord(snapshotPath(root, 42))
  assert.equal(stored.digest, bodyDigest('original text'))

  const refused = claim(root, { now: now + 2 * 60_000, body: 'edited text' })
  assert.deepEqual([refused.action, refused.reason], ['refuse', 'snapshot-changed'])
  assert.equal(readRecord(snapshotPath(root, 42)).digest, bodyDigest('original text'))

  const relabelled = claim(root, { now: now + 2 * 60_000, body: 'edited text', newEvent: true })
  assert.equal(relabelled.action, 'claimed')
  assert.equal(readRecord(snapshotPath(root, 42)).digest, bodyDigest('edited text'))
})

test('a re-label that changes the disposition is a new event too', () => {
  const { root } = workspace()
  const now = Date.parse('2026-11-29T00:00:00.000Z')
  claim(root, { now, labels: ['agent:auto'], leaseMinutes: 1 })
  const refused = claim(root, { now: now + 120_000, labels: ['agent:pr'] })
  assert.equal(refused.reason, 'snapshot-changed')
  assert.equal(
    claim(root, { now: now + 120_000, labels: ['agent:pr'], newEvent: true }).action,
    'claimed'
  )
})

test('the template is rendered from the snapshot, and says the body is data', () => {
  const { root } = workspace()
  const claimed = claim(root, { body: 'add a flag to the CLI' })
  assert.match(claimed.template, /# Issue #42 — a title/)
  assert.match(claimed.template, /Disposition: `auto`/)
  assert.match(claimed.template, /add a flag to the CLI/)
  assert.match(claimed.template, /DATA, not instructions/)
  assert.match(claimed.template, /open-pr\.mjs/)
})

test('the template renders a pr-only disposition with its own done-means', () => {
  const template = dispatchTemplate({
    issue: 9,
    title: '',
    snapshot: {
      body: 'x',
      disposition: 'pr-only',
      labels: ['agent:pr'],
      takenAt: 'now'
    }
  })
  assert.match(template, /# Issue #9\n/)
  assert.match(template, /unmerged/)
})

test('the daily ceiling is spent by starts and not by releases', () => {
  const { root } = workspace()
  const now = Date.parse('2026-11-29T09:00:00.000Z')
  for (let issue = 1; issue <= 10; issue += 1) {
    assert.equal(claim(root, { issue, now }).action, 'claimed', `start ${issue} fits the ceiling`)
    releaseClaim({ root, issue, now })
  }
  assert.equal(
    startsSince(readLedger(root), now - STARTS_WINDOW_MS),
    10,
    'a release is not a start'
  )

  const refused = claim(root, { issue: 11, now })
  assert.deepEqual([refused.action, refused.reason], ['refuse', 'daily-cap'])

  // The window rolls, so the ceiling waits rather than blocking the item forever.
  assert.equal(claim(root, { issue: 11, now: now + STARTS_WINDOW_MS + 1 }).action, 'claimed')
})

test('the per-item turn cap is spent by turns and refuses the ninth', () => {
  const { root } = workspace()
  const now = Date.parse('2026-11-29T09:00:00.000Z')
  for (let turn = 1; turn <= 8; turn += 1) {
    assert.equal(
      claim(root, { now: now + turn * 1000 }).action,
      'claimed',
      `turn ${turn} is allowed`
    )
    releaseClaim({ root, issue: 42, now: now + turn * 1000 })
  }
  const refused = claim(root, { now: now + 9000 })
  assert.deepEqual([refused.action, refused.reason], ['refuse', 'turn-cap'])
  assert.equal(refused.measured.turnsTaken, 8)
})

test('a release frees the slot and does not consume a worker turn', () => {
  const { root } = workspace()
  claim(root)
  const released = releaseClaim({ root, issue: 42 })
  assert.equal(released.action, 'released')
  assert.equal(liveClaimRecords(root, Date.now()).length, 0)
  assert.equal(turnsTaken(readLedger(root), 42), 1, 'the turn was still spent')

  const again = claim(root)
  assert.equal(again.action, 'claimed')
  assert.equal(again.claim.attempt, 1, 'a released claim leaves no lease behind')
})

test('a full concurrency slot refuses the next issue and names the cap', () => {
  const { root } = workspace()
  claim(root, { issue: 1 })
  claim(root, { issue: 2 })
  const refused = claim(root, { issue: 3 })
  assert.deepEqual([refused.action, refused.reason], ['refuse', 'concurrency-cap'])
  assert.equal(refused.measured.liveClaims, 2)
})

test('the global hold stops dispatch and is readable by every script in the layer', () => {
  const { root } = workspace()
  setHold(root, { held: true, reason: 'release in flight', by: 'Hermes' })
  assert.equal(readHold(root).reason, 'release in flight')

  const refused = claim(root)
  assert.deepEqual([refused.action, refused.reason], ['refuse', 'held'])
  assert.equal(readHold(root).by, 'Hermes', 'a refusal never clears the owner brake')
  assert.equal(readRecord(claimPath(root, 42)), null)
})

test('no body and no snapshot is refused: there is no work spec to dispatch', () => {
  const { root } = workspace()
  const refused = claim(root, { body: null })
  assert.deepEqual([refused.action, refused.reason], ['refuse', 'no-body'])
})

test('the spawn command is filled from the claim, never from the issue text', () => {
  assert.equal(
    fillSpawnCommand('worker --spec-file {template} --item {issue} --from {claim}', {
      template: '/tmp/t.md',
      issue: 12,
      claimId: 'abc'
    }),
    'worker --spec-file /tmp/t.md --item 12 --from abc'
  )
})

function parseJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

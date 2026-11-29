// The snapshot is the work spec a dispatch is built from, and it is re-taken only for a labelling event.
//
// Why this is its own file: the one rule it holds is the inverse of a guard rule — a call with no body is
// never a labelling, even carrying `--new-event`, because `releaseClaim` reads a newer `takenAt` as a label
// event and leaves no finished marker. The dispatch-guard suite is at its max-lines cap, so this case lives
// beside it rather than in it.
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { claimIssue, readCompleted, releaseClaim, snapshotPath } from './dispatch-guard.mjs'
import { readRecord } from './lib/bot-state.mjs'

function workspace() {
  const root = mkdtempSync(join(tmpdir(), 'orca-dispatch-snapshot-'))
  return { root }
}

test('a body-less title edit with no agent label is not a labelling, so a finished issue stays finished', () => {
  const { root } = workspace()
  const now = Date.parse('2026-11-29T00:00:00.000Z')
  const first = claimIssue({
    root,
    issue: 42,
    labels: ['agent:auto'],
    title: 'a title',
    body: 'do the thing',
    now,
    leaseMinutes: 1
  })
  assert.equal(first.action, 'claimed')

  // What a title edit looks like from the event payload: no body, no agent label, `--new-event` set.
  const edited = claimIssue({
    root,
    issue: 42,
    labels: [],
    title: 'a better title',
    body: null,
    now: now + 120_000,
    newEvent: true
  })
  assert.equal(edited.reason, 'snapshot-changed')
  assert.equal(readRecord(snapshotPath(root, 42)).title, 'a title', 'the spec is not rewritten')

  // A re-taken snapshot is a label event to `releaseClaim`, and the finish marker would be skipped: the
  // issue would then be dispatchable again with no label event anywhere.
  const released = releaseClaim({
    root,
    issue: 42,
    claimId: first.claim.claimId,
    outcome: 'done',
    now: now + 180_000
  })
  assert.equal(released.superseded, false)
  assert.equal(readCompleted(root, 42).outcome, 'done')
})

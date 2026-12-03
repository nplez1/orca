// One claim store serves every repo the guard arbitrates, and every repo has a `#5`.
//
// Why this is its own file: the failure is silent — homelab's fifth issue holding, blocking or finishing
// orca's reads as "already claimed", not as a bug — so the invariant is pinned here rather than argued in
// a review. `dispatch-guard.test.mjs` keeps the state machine; this keeps the namespace.
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { claimIssue, completedPath, releaseClaim, snapshotPath } from './lib/dispatch-store.mjs'
import { readRecord } from './lib/bot-state.mjs'

test('two repos with the same issue number never share a claim', () => {
  const root = mkdtempSync(join(tmpdir(), 'orca-dispatch-scope-'))
  const body = 'Fix the thing in #5.\n'
  const orca = claimIssue({ root, repo: 'nplez1/orca', issue: 5, labels: ['agent:auto'], body })
  assert.equal(orca.action, 'claimed')
  const homelab = claimIssue({
    root,
    repo: 'nplez1/homelab',
    issue: 5,
    labels: ['agent:auto'],
    body
  })
  assert.equal(homelab.action, 'claimed', 'the second repo is a different claim, not a refusal')
  assert.notEqual(orca.claim.claimId, homelab.claim.claimId)

  releaseClaim({
    root,
    repo: 'nplez1/orca',
    issue: 5,
    claimId: orca.claim.claimId,
    outcome: 'done'
  })
  assert.equal(
    readRecord(completedPath(root, 5, 'nplez1/homelab')),
    null,
    'the other repo is untouched'
  )
  assert.notEqual(readRecord(completedPath(root, 5, 'nplez1/orca')), null)
  assert.equal(readRecord(snapshotPath(root, 5, 'nplez1/homelab')).issue, 5)
  assert.notEqual(readRecord(snapshotPath(root, 5, 'nplez1/orca')), null)
})

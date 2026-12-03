// The landing sequence: approve this head, then merge it — the order, the two argv vectors, and what a
// failure does. Tested because the failure that matters here is silent: `merge: true` and a merge attempted
// with no approval on a repository where nothing but this script ever approves.
//
//   node --test local/merge-landing.test.mjs
import assert from 'node:assert/strict'
import test from 'node:test'
import { approvalBody, approvedFor, landMerge, mergeArgv, reviewArgv } from './merge-landing.mjs'

const PR = 520
const HEAD = 'a'.repeat(40)
const APP = 'lab-agent-np'
const ARTIFACT = {
  version: 1,
  head: HEAD,
  base: 'b'.repeat(40),
  reviewer: 'claude/opus',
  thinking: 'high',
  verdict: 'clean',
  findings: [
    {
      id: 'F1',
      severity: 'MINOR',
      file: 'local/merge-if-ready.mjs',
      line: 631,
      resolved: false,
      title: 'a finding'
    }
  ]
}

test('the merge argv names the method the ruleset permits, and keeps the head pin', () => {
  const argv = mergeArgv({ pr: PR, repo: 'nplez1/orca', head: HEAD })
  assert.deepEqual(argv, [
    'pr',
    'merge',
    '520',
    '--repo',
    'nplez1/orca',
    '--squash',
    '--match-head-commit',
    HEAD
  ])
  // Why: `--merge` is what the base branch policy refuses, and the head pin is what keeps the merged
  // revision the gated one — losing either is silent until a merge fails or lands the wrong tree.
  assert.equal(argv.includes('--merge'), false, 'a merge commit is not a permitted method here')
})

test('the review argv approves that pull request with the artifact-citing body', () => {
  assert.deepEqual(reviewArgv({ pr: PR, repo: 'nplez1/orca', body: 'BODY' }), [
    'pr',
    'review',
    '520',
    '--repo',
    'nplez1/orca',
    '--approve',
    '--body',
    'BODY'
  ])
})

test('the review body cites the artifact, the head it covers, the gates and the open findings', () => {
  const body = approvalBody({
    artifact: ARTIFACT,
    artifactFile: '/common/orca-review-verdicts/aaaaaaaaaaaa.json',
    head: 'c'.repeat(40),
    gates: {
      unit: { ok: true, reason: 'gate 1 not required — nothing global changed' },
      lint: { ok: true }
    }
  })
  assert.match(body, /\/common\/orca-review-verdicts\/aaaaaaaaaaaa\.json/)
  assert.match(body, new RegExp(HEAD))
  assert.match(body, new RegExp(ARTIFACT.base))
  assert.match(body, /gate 1 not required/)
  assert.match(body, /every required CI check \(fork-pr-gates: typecheck/)
  assert.match(body, /MINOR F1 local\/merge-if-ready\.mjs:631/)
  // A head the artifact covers only through the delta rule says so, rather than claiming it was reviewed.
  assert.match(body, /delta since the reviewed head/)
})

test('the body names the checks the decision used, and says how a carried verdict covered the head', () => {
  const carried = approvalBody({
    artifact: ARTIFACT,
    artifactFile: '/common/orca-review-verdicts/aaaaaaaaaaaa.json',
    head: 'c'.repeat(40),
    required: ['fork-pr-gates: typecheck'],
    coverage: { carried: true, seam: 'deadbeef' }
  })
  assert.match(carried, /every required CI check \(fork-pr-gates: typecheck\)/)
  assert.equal(/changed lines/.test(carried), false, 'the default list is not what ran')
  assert.match(carried, /carried across an unchanged rebase \(seam `deadbeef`\)/)
})

test('an approval counts only for the commit it was submitted against, and only from the App', () => {
  const older = {
    state: 'APPROVED',
    commit: { oid: 'd'.repeat(40) },
    author: { login: APP }
  }
  const atHead = { state: 'APPROVED', commit: { oid: HEAD }, author: { login: APP } }
  assert.equal(approvedFor({ reviews: [older], head: HEAD }), null)
  assert.equal(approvedFor({ reviews: [older, atHead], head: HEAD }), atHead)
  assert.equal(
    approvedFor({ reviews: [{ state: 'COMMENTED', commit: { oid: HEAD } }], head: HEAD }),
    null
  )
  // Why the login: the fork is public, so an APPROVED review from an account without write access is one
  // GitHub will not count — accepting it would skip the App's own review for good.
  assert.equal(
    approvedFor({ reviews: [{ ...atHead, author: { login: 'somebody' } }], head: HEAD }),
    null
  )
})

test('a decided merge approves first, then merges, and submits no second review', () => {
  const calls = []
  const gh = () => JSON.stringify({ reviews: [] })
  const exec = (argv) => calls.push(argv)
  const landed = landMerge({
    pr: PR,
    repo: 'nplez1/orca',
    head: HEAD,
    artifact: ARTIFACT,
    commonDir: '/common',
    gates: { unit: { ok: true, reason: 'gate 1 not required' }, lint: { ok: true } },
    gh,
    exec
  })
  assert.deepEqual(landed, { ok: true, approval: 'submitted' })
  assert.equal(calls.length, 2)
  assert.deepEqual(calls[0].slice(0, 3), ['pr', 'review', '520'], 'the review comes first')
  assert.ok(calls[0].includes('--approve'), 'a comment is not an approval')
  assert.match(calls[0].join(' '), /--body Approving on the stored verdict artifact/)
  assert.deepEqual(calls[1].slice(0, 3), ['pr', 'merge', '520'])
})

test('a failed approval refuses the merge instead of merging unapproved', () => {
  const calls = []
  const landed = landMerge({
    pr: PR,
    head: HEAD,
    artifact: ARTIFACT,
    commonDir: '/common',
    gh: () => JSON.stringify({ reviews: [] }),
    exec: (argv) => {
      if (argv[1] === 'review') {
        throw new Error('GraphQL: Resource not accessible by integration')
      }
      calls.push(argv)
    }
  })
  assert.equal(landed.ok, false)
  assert.equal(landed.approval, 'failed')
  assert.match(landed.problem, /refusing to merge/)
  assert.match(landed.problem, /Resource not accessible by integration/)
  assert.deepEqual(calls, [], 'no merge is attempted')
})

test('a repeat run finds its own approval for this head and only merges', () => {
  const calls = []
  const gh = () =>
    JSON.stringify({
      reviews: [{ state: 'APPROVED', commit: { oid: HEAD }, author: { login: 'lab-agent-np' } }]
    })
  const merged = landMerge({
    pr: PR,
    head: HEAD,
    artifact: ARTIFACT,
    commonDir: '/common',
    gh,
    exec: (a) => calls.push(a)
  })
  assert.deepEqual(merged, { ok: true, approval: 'existing' })
  assert.equal(calls.length, 1, 'no second review is stacked')
  assert.deepEqual(calls[0].slice(0, 3), ['pr', 'merge', '520'])
})

test('a merge that fails after the review landed is a refusal, not a throw', () => {
  const landed = landMerge({
    pr: PR,
    head: HEAD,
    artifact: ARTIFACT,
    commonDir: '/common',
    gh: () => JSON.stringify({ reviews: [] }),
    exec: (argv) => {
      if (argv[1] === 'merge') {
        throw new Error('GraphQL: Pull request is not mergeable')
      }
    }
  })
  // Why: the review has already landed, so the record has to say so and the decision record has to print —
  // a throw here would skip both, and the next tick would have to rediscover the approval.
  assert.equal(landed.ok, false)
  assert.equal(landed.approval, 'submitted')
  assert.match(landed.problem, /the approval stands/)
  assert.match(landed.problem, /not mergeable/)
})

test('an unreadable review list refuses, because "nothing approved it" would be a guess', () => {
  const landed = landMerge({
    pr: PR,
    head: HEAD,
    artifact: ARTIFACT,
    commonDir: '/common',
    gh: () => {
      throw new Error('gh: not logged in')
    },
    exec: () => assert.fail('nothing may run when the reviews cannot be read')
  })
  assert.equal(landed.ok, false)
  assert.match(landed.problem, /not logged in/)
})

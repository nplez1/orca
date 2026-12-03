// The landing sequence: approve this head, then merge it — the order, the two request vectors, and what a
// failure does. Tested because the failures that matter here are silent: `merge: true` with no approval on a
// repository where nothing but this script ever approves, and a merge request GitHub answers without merging.
//
//   node --test local/merge-landing.test.mjs
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  approvalBody,
  approvedFor,
  landMerge,
  mergeRequest,
  parseMergeResponse,
  reviewArgv
} from './merge-landing.mjs'

const PR = 520
const HEAD = 'a'.repeat(40)
const MERGED_SHA = 'f'.repeat(40)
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
const MERGED = JSON.stringify({
  sha: MERGED_SHA,
  merged: true,
  message: 'Pull Request successfully merged'
})

/** A `gh` that answers each verb from a map, and records the calls in order. */
function fakeGh({ reviews = [], onMerge = MERGED, onReview = '', failOn = null } = {}) {
  const calls = []
  const run = (argv) => {
    calls.push(argv)
    if (argv[1] === failOn) {
      throw new Error('gh: Pull Request is not mergeable (HTTP 405)')
    }
    if (argv[0] === 'api') {
      return onMerge
    }
    if (argv[1] === 'view') {
      return JSON.stringify({ reviews })
    }
    return onReview
  }
  return { calls, run }
}

test('the merge request is the API endpoint, with the permitted method and the head pin', () => {
  const argv = mergeRequest({ pr: PR, repo: 'nplez1/orca', head: HEAD })
  assert.deepEqual(argv, [
    'api',
    '-X',
    'PUT',
    'repos/nplez1/orca/pulls/520/merge',
    '-f',
    'merge_method=squash',
    '-f',
    `sha=${HEAD}`
  ])
  // Why: `gh pr merge` refuses a BLOCKED pull request client-side and never reaches GitHub, so the App's bypass
  // is never evaluated; `merge_method=squash` is what the ruleset permits, and `sha` is what
  // `--match-head-commit` guaranteed — dropping it would merge whatever the branch points at by then.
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

test('the merge response decides the merge: a sha is one, a message is a refusal', () => {
  assert.deepEqual(parseMergeResponse(MERGED), { merged: true, sha: MERGED_SHA })
  assert.deepEqual(
    parseMergeResponse(JSON.stringify({ merged: false, message: 'Pull Request is not mergeable' })),
    { merged: false, message: 'Pull Request is not mergeable' }
  )
  // Why: `merged: true` without a sha is not a merge anyone can point at, and a body that is not JSON is
  // what a proxy page or an empty answer looks like — neither may read as success.
  assert.equal(parseMergeResponse(JSON.stringify({ merged: true })).merged, false)
  assert.match(parseMergeResponse('<html>502</html>').message, /not JSON/)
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
  const { calls, run } = fakeGh()
  const landed = landMerge({
    pr: PR,
    repo: 'nplez1/orca',
    head: HEAD,
    artifact: ARTIFACT,
    commonDir: '/common',
    gates: { unit: { ok: true, reason: 'gate 1 not required' }, lint: { ok: true } },
    run
  })
  assert.deepEqual(landed, { ok: true, approval: 'submitted', sha: MERGED_SHA })
  assert.deepEqual(calls[0].slice(0, 2), ['pr', 'view'], 'the idempotence read comes first')
  assert.deepEqual(calls[1].slice(0, 3), ['pr', 'review', '520'], 'then the review')
  assert.ok(calls[1].includes('--approve'), 'a comment is not an approval')
  assert.match(calls[1].join(' '), /--body Approving on the stored verdict artifact/)
  assert.deepEqual(calls[2], mergeRequest({ pr: PR, repo: 'nplez1/orca', head: HEAD }))
})

test('a failed approval refuses the merge instead of merging unapproved', () => {
  const { calls, run } = fakeGh({ failOn: 'review' })
  const landed = landMerge({
    pr: PR,
    head: HEAD,
    artifact: ARTIFACT,
    commonDir: '/common',
    run
  })
  assert.equal(landed.ok, false)
  assert.equal(landed.approval, 'failed')
  assert.match(landed.problem, /refusing to merge/)
  assert.match(landed.problem, /not mergeable/)
  assert.deepEqual(
    calls.filter((argv) => argv[0] === 'api'),
    [],
    'the merge request is never sent'
  )
})

test('an API answer that did not merge is a refusal, and says what GitHub said', () => {
  const { run } = fakeGh({
    onMerge: JSON.stringify({ merged: false, message: 'Pull Request is not mergeable' })
  })
  const landed = landMerge({ pr: PR, head: HEAD, artifact: ARTIFACT, commonDir: '/common', run })
  assert.equal(landed.ok, false)
  assert.equal(landed.approval, 'submitted', 'the approval stands')
  assert.match(landed.problem, /Pull Request is not mergeable/)
  assert.equal(landed.sha, undefined, 'nothing is reported as merged')
})

test('a repeat run finds its own approval for this head and only merges', () => {
  const { calls, run } = fakeGh({
    reviews: [{ state: 'APPROVED', commit: { oid: HEAD }, author: { login: APP } }]
  })
  const landed = landMerge({ pr: PR, head: HEAD, artifact: ARTIFACT, commonDir: '/common', run })
  assert.deepEqual(landed, { ok: true, approval: 'existing', sha: MERGED_SHA })
  assert.equal(calls.length, 2, 'the read and the merge, and no second review')
  assert.deepEqual(calls[1], mergeRequest({ pr: PR, repo: 'nplez1/orca', head: HEAD }))
})

test('a merge request that throws after the review landed is a refusal, not a throw', () => {
  const fake = fakeGh()
  // Why this shape: Node's execFileSync error carries the whole command on its first line, `gh api`'s JSON
  // error body on stdout and its own line on stderr — so the reason has to be recovered from those, not from
  // the message.
  const refused = Object.assign(
    new Error(
      'Command failed: gh api -X PUT repos/nplez1/orca/pulls/520/merge\ngh: Pull Request is not mergeable (HTTP 405)'
    ),
    { stdout: JSON.stringify({ message: 'Pull Request is not mergeable' }), stderr: 'gh: HTTP 405' }
  )
  const landed = landMerge({
    pr: PR,
    head: HEAD,
    artifact: ARTIFACT,
    commonDir: '/common',
    run: (argv) => {
      if (argv[0] === 'api') {
        throw refused
      }
      return fake.run(argv)
    }
  })
  // Why: the review has already landed, so the record has to say so and the decision record has to print —
  // a throw here would skip both, and the next tick would have to rediscover the approval.
  assert.equal(landed.ok, false)
  assert.equal(landed.approval, 'submitted')
  assert.match(landed.problem, /the approval stands/)
  assert.match(landed.problem, /Pull Request is not mergeable/, "GitHub's reason, not Node's")
  assert.equal(/Command failed/.test(landed.problem), false)
})

test('a transport failure with no answer says the outcome is unknown rather than refused', () => {
  const fake = fakeGh()
  const landed = landMerge({
    pr: PR,
    head: HEAD,
    artifact: ARTIFACT,
    commonDir: '/common',
    run: (argv) => {
      if (argv[0] === 'api') {
        throw Object.assign(new Error('socket hang up'), { stdout: '', stderr: '' })
      }
      return fake.run(argv)
    }
  })
  assert.equal(landed.ok, false)
  assert.match(landed.problem, /the outcome is unknown/)
  assert.equal(/was refused/.test(landed.problem), false, 'no answer is not a refusal')
})

test('an unreadable review list refuses, because "nothing approved it" would be a guess', () => {
  const landed = landMerge({
    pr: PR,
    head: HEAD,
    artifact: ARTIFACT,
    commonDir: '/common',
    run: () => {
      throw new Error('gh: not logged in')
    }
  })
  assert.equal(landed.ok, false)
  assert.match(landed.problem, /not logged in/)
})

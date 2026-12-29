// The landing sequence: approve this head, then merge it — the order, the two requests, and what each kind of
// failure means. Tested because the failures that matter here are silent or mis-reported: `merge: true` with no
// approval on a repository where nothing but this script approves, and a merge that may have landed but is
// reported as if nothing happened.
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
  reviewRequest
} from './merge-landing.mjs'
import { REVIEWER } from './pr-body-claims.mjs'

const PR = 520
const HEAD = 'a'.repeat(40)
const MERGED_SHA = 'f'.repeat(40)
const APP = 'lab-agent-np'
const ARTIFACT = {
  version: 1,
  head: HEAD,
  base: 'b'.repeat(40),
  reviewer: `${REVIEWER.provider}/${REVIEWER.alias}`,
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
function fakeGh({ reviews = [], onMerge = MERGED, mergeError = null } = {}) {
  const calls = []
  const run = (argv) => {
    calls.push(argv)
    if (argv[0] === 'api' && argv[2] === 'PUT') {
      if (mergeError) {
        throw mergeError
      }
      return onMerge
    }
    if (argv[1] === 'view') {
      return JSON.stringify({ reviews })
    }
    return ''
  }
  return { calls, run }
}

/**
 * The shape `execFileSync` throws for a non-2xx `gh api`: the command on the message's first line, `gh`'s
error line with its HTTP status on stderr, and the body on stdout (JSON, or whatever came back). Node's
 * message is never where the reason is, and the status is only on stderr.
 */
function ghHttpError({ status, body, stderr, raw = undefined }) {
  return Object.assign(
    new Error(`Command failed: gh api -X PUT repos/x/y/pulls/${PR}/merge\n${stderr}`),
    {
      stdout: raw !== undefined ? raw : body === undefined ? '' : JSON.stringify(body),
      stderr: `gh: ${stderr} (HTTP ${status})`
    }
  )
}

const OK_GATES = { unit: { ok: true, reason: 'gate 1 not required' }, lint: { ok: true } }

test('the merge request is the API endpoint, with the permitted method and the head pin', () => {
  assert.deepEqual(mergeRequest({ pr: PR, repo: 'nplez1/orca', head: HEAD }), [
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

test('the review request names the commit it approves, not whatever the head is by then', () => {
  assert.deepEqual(reviewRequest({ pr: PR, repo: 'nplez1/orca', head: HEAD, body: 'BODY' }), [
    'api',
    '-X',
    'POST',
    'repos/nplez1/orca/pulls/520/reviews',
    '-f',
    `commit_id=${HEAD}`,
    '-f',
    'event=APPROVE',
    '-f',
    'body=BODY'
  ])
  // Why `commit_id`: `gh pr review` approves the current head, so a push between the decision and the approval
  // would be the revision approved — the sha pin would refuse the merge, but the record would be a lie.
})

test('only a sha is a merge: a zero-exit answer without one is unknown, not a refusal', () => {
  assert.deepEqual(parseMergeResponse(MERGED), { outcome: 'merged', merged: true, sha: MERGED_SHA })
  // Why: a zero exit means `gh` reached GitHub and got a 2xx, so a body without `merged: true` is not.
  // evidence of a refusal — and reporting one would tell an operator nothing happened when nobody knows.
  for (const raw of [
    JSON.stringify({ merged: false, message: 'Pull Request is not mergeable' }),
    JSON.stringify({ merged: true }),
    '<html>502</html>',
    ''
  ]) {
    const answer = parseMergeResponse(raw)
    assert.equal(answer.outcome, 'unknown', `${raw} is not a merge and not a refusal`)
    assert.equal(answer.merged, null)
  }
})

test('a parsed error body on a 4xx is a refusal carrying GitHub’s message', () => {
  const { run } = fakeGh({
    mergeError: ghHttpError({
      status: 405,
      body: { message: 'Pull Request is not mergeable' },
      stderr: 'Pull Request is not mergeable'
    })
  })
  const landed = landMerge({
    pr: PR,
    head: HEAD,
    artifact: ARTIFACT,
    commonDir: '/common',
    gates: OK_GATES,
    run
  })
  assert.equal(landed.outcome, 'refused')
  assert.equal(landed.merged, false)
  assert.match(landed.problem, /refused \(Pull Request is not mergeable\)/)
  assert.equal(/Command failed/.test(landed.problem), false, "GitHub's reason, not Node's")
})

test('a transport failure with stderr and no body is unknown, and quotes the error not the hint', () => {
  // The real shape of a DNS failure: no HTTP answer, `gh`'s error first and its hint last.
  const { run } = fakeGh({
    mergeError: Object.assign(new Error('Command failed: gh api -X PUT …'), {
      stdout: '',
      stderr:
        'dial tcp: lookup api.github.com: no such host\ngh: check your internet connection or githubstatus.com\n'
    })
  })
  const landed = landMerge({
    pr: PR,
    head: HEAD,
    artifact: ARTIFACT,
    commonDir: '/common',
    gates: OK_GATES,
    run
  })
  assert.equal(landed.outcome, 'unknown')
  assert.equal(landed.merged, null)
  assert.match(landed.problem, /the outcome is unknown/)
  assert.match(landed.problem, /no such host/)
  assert.equal(
    /check your internet connection/.test(landed.problem),
    false,
    'the hint is not the error'
  )
  assert.equal(
    /was refused/.test(landed.problem),
    false,
    'a request that may have landed is not refused'
  )
})

test('a failure with neither body nor stderr is unknown too', () => {
  const { run } = fakeGh({
    mergeError: Object.assign(new Error('spawn gh ENOENT'), { stdout: '', stderr: '' })
  })
  const landed = landMerge({
    pr: PR,
    head: HEAD,
    artifact: ARTIFACT,
    commonDir: '/common',
    gates: OK_GATES,
    run
  })
  assert.equal(landed.outcome, 'unknown')
  assert.match(landed.problem, /no error body and no stderr/)
})

// Why: a 5xx is GitHub failing while it handled the merge, so it may have landed behind that error — the same
// danger as a transport failure, and the same answer. Only a 4xx is GitHub saying it will not.
test('a 5xx with a JSON body is unknown, and still says what GitHub said', () => {
  const { run } = fakeGh({
    mergeError: ghHttpError({
      status: 500,
      body: { message: 'Server Error' },
      stderr: 'Server Error'
    })
  })
  const landed = landMerge({
    pr: PR,
    head: HEAD,
    artifact: ARTIFACT,
    commonDir: '/common',
    gates: OK_GATES,
    run
  })
  assert.equal(landed.outcome, 'unknown')
  assert.equal(landed.merged, null)
  assert.match(landed.problem, /the outcome is unknown/)
  assert.match(landed.problem, /Server Error/)
  assert.equal(/was refused/.test(landed.problem), false)
})

test('a 502 with an HTML body is unknown, not a refusal', () => {
  const { run } = fakeGh({
    mergeError: ghHttpError({
      status: 502,
      raw: '<html><body>Bad Gateway</body></html>',
      stderr: 'Bad Gateway'
    })
  })
  const landed = landMerge({
    pr: PR,
    head: HEAD,
    artifact: ARTIFACT,
    commonDir: '/common',
    gates: OK_GATES,
    run
  })
  assert.equal(landed.outcome, 'unknown')
  assert.match(landed.problem, /Bad Gateway/)
})

test("a 422's reason carries its object and string details", () => {
  const { run } = fakeGh({
    mergeError: ghHttpError({
      status: 422,
      body: {
        message: 'Validation Failed',
        errors: [{ message: 'No commits between base and head' }, 'Head branch was modified']
      },
      stderr: 'Validation Failed'
    })
  })
  const landed = landMerge({
    pr: PR,
    head: HEAD,
    artifact: ARTIFACT,
    commonDir: '/common',
    gates: OK_GATES,
    run
  })
  assert.equal(landed.outcome, 'refused')
  assert.match(
    landed.problem,
    /Validation Failed: No commits between base and head: Head branch was modified/
  )
})

test('a decided merge approves first, then merges, and submits no second review', () => {
  const { calls, run } = fakeGh()
  const landed = landMerge({
    pr: PR,
    head: HEAD,
    artifact: ARTIFACT,
    commonDir: '/common',
    gates: OK_GATES,
    run
  })
  assert.deepEqual(landed, {
    ok: true,
    outcome: 'merged',
    merged: true,
    approval: 'submitted',
    sha: MERGED_SHA
  })
  assert.deepEqual(calls[0].slice(0, 2), ['pr', 'view'], 'the idempotence read comes first')
  assert.deepEqual(calls[1].slice(0, 9), [
    'api',
    '-X',
    'POST',
    'repos/nplez1/orca/pulls/520/reviews',
    '-f',
    `commit_id=${HEAD}`,
    '-f',
    'event=APPROVE',
    '-f'
  ])
  assert.match(calls[1].at(-1), /^body=Approving on the stored verdict artifact/)
  assert.deepEqual(calls[2], mergeRequest({ pr: PR, repo: 'nplez1/orca', head: HEAD }))
})

test('a failed approval refuses the merge instead of merging unapproved', () => {
  const { calls, run } = fakeGh()
  const landed = landMerge({
    pr: PR,
    head: HEAD,
    artifact: ARTIFACT,
    commonDir: '/common',
    gates: OK_GATES,
    run: (argv) => {
      if (argv[0] === 'api' && argv[2] === 'POST') {
        throw ghHttpError({
          status: 422,
          body: { message: 'Validation Failed' },
          stderr: 'gh: HTTP 422'
        })
      }
      return run(argv)
    }
  })
  assert.equal(landed.ok, false)
  assert.equal(landed.outcome, 'unapproved')
  assert.equal(landed.merged, false)
  assert.match(landed.problem, /stands unapproved/)
  assert.match(landed.problem, /Validation Failed/)
  assert.deepEqual(
    calls.filter((argv) => argv[0] === 'api' && argv[2] === 'PUT'),
    [],
    'the merge request is never sent'
  )
})

test('a repeat run finds its own approval for this head and only merges', () => {
  const { calls, run } = fakeGh({
    reviews: [{ state: 'APPROVED', commit: { oid: HEAD }, author: { login: APP } }]
  })
  const landed = landMerge({
    pr: PR,
    head: HEAD,
    artifact: ARTIFACT,
    commonDir: '/common',
    gates: OK_GATES,
    run
  })
  assert.equal(landed.outcome, 'merged')
  assert.equal(landed.approval, 'existing')
  assert.equal(calls.length, 2, 'the read and the merge, and no second review')
  assert.deepEqual(calls[1], mergeRequest({ pr: PR, repo: 'nplez1/orca', head: HEAD }))
})

test('an unreadable review list refuses, because "nothing approved it" would be a guess', () => {
  const landed = landMerge({
    pr: PR,
    head: HEAD,
    artifact: ARTIFACT,
    commonDir: '/common',
    gates: OK_GATES,
    run: () => {
      throw new Error('gh: not logged in')
    }
  })
  assert.equal(landed.ok, false)
  assert.equal(landed.outcome, 'unreadable')
  assert.match(landed.problem, /not logged in/)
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
  const older = { state: 'APPROVED', commit: { oid: 'd'.repeat(40) }, author: { login: APP } }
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

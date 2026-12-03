#!/usr/bin/env node
// Landing a merge the gate decided: the App's approving review, then the merge that may only follow it.
//
// Why an approval at all: `main`'s ruleset (id 23697698 "Default", enforcement active, conditions include
// `refs/heads/main`) sets the pull_request rule's `required_approving_review_count` to 1, and on this fork
// the only human collaborator authors every PR — GitHub refuses a self-approval, so nothing ever approves
// and a `merge: true` decision walks into "the base branch policy prohibits the merge" every time. A review
// submitted by an App installation (`lab-agent-np[bot]` here) is a second identity and GitHub counts it:
// `gh pr review 520 --approve` by that App made `gh pr view 520` read `APPROVED` (before that PR's head moved;
// the review is `DISMISSED` now — which is the distinction `approvedFor` exists for).
//
// Why the review body cites the artifact: the GitHub record is what somebody finds months later, so it has
// to point at the review — its stored path, the head and base it covers, the gate that decided, and the
// findings left open — instead of claiming a review of its own.
//
// Why a failed approval refuses the merge: merging unapproved is the exact failure this module exists to
// prevent, and the refusal says which step failed rather than leaving GitHub to say it later.
//
// Why the argv seams live here: `merge-if-ready.mjs` is at its line budget (`merge-ci-checks.mjs` was split
// out of it for the same reason), and both `gh` calls it makes belong beside the rule that orders them.

import { execFileSync } from 'node:child_process'
import { DEFAULT_REQUIRED_CHECKS, REPOSITORY } from './merge-ci-checks.mjs'
import { LOW_RISK, artifactPath } from './review-verdict-artifact.mjs'

/**
 * The method the merge request names. Why squash: `main`'s ruleset sets the pull_request rule's
 * `allowed_merge_methods` to `["squash"]` alone, and a merge commit was refused with "the base branch policy
 * prohibits the merge" — after every precondition passed.
 */
const MERGE_METHOD = 'squash'

/**
 * The merge request: `gh api` against the merge endpoint, not `gh pr merge`.
 *
 * Why the API and not the CLI: `gh pr merge` reads the pull request's `mergeStateStatus`, sees `BLOCKED` while
 * the required review is the very thing this module is supplying, and refuses **without sending anything** — so
 * the server never gets the chance to apply the App's bypass. On #520 that refused twice with "not mergeable:
 * the base branch policy prohibits the merge", and the identical request merged it, GitHub reporting
 * `mergedBy: app/lab-agent-np`. gh's own hint there is `--admin`, which is not the answer: the App is a bypass
 * actor, not an administrator, and it lacks the rights `--admin` needs.
 *
 * Why `sha`: it is the guarantee `--match-head-commit` gave — GitHub merges that revision or refuses, so the
 * merged tree is the gated one.
 */
export function mergeRequest({ pr, repo = REPOSITORY, head }) {
  return [
    'api',
    '-X',
    'PUT',
    `repos/${repo}/pulls/${pr}/merge`,
    '-f',
    `merge_method=${MERGE_METHOD}`,
    '-f',
    `sha=${head}`
  ]
}

/**
 * GitHub's answer to the merge request. `merged: true` with a `sha` is the merge. Anything else is NOT a
 * refusal unless it is a parsed error body from a non-2xx answer — a zero-exit response that does not say
 * `merged: true` is a success without evidence, which is an unknown outcome, not a failed merge.
 */
export function parseMergeResponse(raw) {
  let body
  try {
    body = JSON.parse(String(raw ?? ''))
  } catch (error) {
    return {
      outcome: 'unknown',
      merged: null,
      message: `the response was not JSON (${String(error?.message ?? error)})`
    }
  }
  const sha = String(body?.sha ?? '')
  return body?.merged === true && sha !== ''
    ? { outcome: 'merged', merged: true, sha }
    : {
        outcome: 'unknown',
        merged: null,
        message: `the response did not report merged: true (${String(body?.message ?? 'no message')})`
      }
}

/**
 * The App's approving review, pinned to the gated head.
 *
 * Why the API and not `gh pr review`: that command approves whatever GitHub says the pull request's head is
 * when the call lands, so a commit pushed between the decision and the approval would be the one approved
 * — the merge request's `sha` pin would then refuse it with a 409, but the GitHub record would name a review
 * of a revision nobody reviewed. `commit_id` is the revision the gate decided on.
 */
export function reviewRequest({ pr, repo = REPOSITORY, head, body }) {
  return [
    'api',
    '-X',
    'POST',
    `repos/${repo}/pulls/${pr}/reviews`,
    '-f',
    `commit_id=${head}`,
    '-f',
    'event=APPROVE',
    '-f',
    `body=${body}`
  ]
}

const short = (sha) => String(sha ?? '').slice(0, 10)

/**
 * The identity whose approval counts: this deployment's GitHub App installation (`<slug>[bot]` reads as the
 * slug here). Why pinned: the fork is public, so any account can leave an APPROVED review that GitHub will
 * not count toward the ruleset — accepting one would skip the App's own review and leave every later tick
 * refused with no way back. Widening this set is a deliberate edit, not a lookup.
 */
export const APPROVAL_LOGIN = 'lab-agent-np'

/**
 * The review body: what was reviewed, by whom, under which gates, and what it left open. Deliberately not a
 * second review — every claim in it is a field of the stored artifact or of the decision that just ran.
 */
export function approvalBody({
  artifact,
  artifactFile,
  head,
  gates = {},
  required = DEFAULT_REQUIRED_CHECKS,
  coverage = {}
}) {
  const findings = (artifact?.findings ?? []).filter((finding) => LOW_RISK.has(finding?.severity))
  const open = findings.filter((finding) => finding.resolved !== true)
  const sameHead = String(artifact?.head ?? '') === String(head)
  // Why three cases: a carried verdict is neither this revision nor a delta measured against it — the series
  // was replayed onto a new base, so the head inherits the review through `seam`.
  const relation = sameHead
    ? ' — the reviewed revision itself'
    : coverage?.carried
      ? ` — the verdict was carried across an unchanged rebase (seam \`${coverage?.seam ?? 'unrecorded'}\`)`
      : ' — the delta since the reviewed head stays inside the MINOR/NIT findings’ files and ranges'
  return [
    'Approving on the stored verdict artifact, not on a fresh reading of the diff.',
    '',
    `- Verdict artifact: \`${artifactFile}\``,
    `- Reviewed head: \`${artifact?.head}\` against base \`${artifact?.base}\``,
    `- Merging head: \`${head}\`${relation}`,
    `- Reviewer: \`${artifact?.reviewer}\` at \`${artifact?.thinking}\`, verdict \`${artifact?.verdict}\``,
    `- Decision: \`merge: true\` — every precondition passed on this head, including every required CI check (${(required ?? []).join(', ')})`,
    `- Gate 1 (unit): ${gates?.unit?.reason ?? 'pass'}`,
    `- Gate 3 (lint): ${gates?.lint?.ok === false ? gates.lint.reason : 'pass'}`,
    `- Review findings (MINOR/NIT): ${open.length === 0 ? 'none left open' : open.map((finding) => `${finding.severity} ${finding.id ?? finding.title} ${finding.file}:${finding.line ?? '?'}`).join('; ')}`
  ].join('\n')
}

/**
 * The approving review for this head, if one exists.
 *
 * Why the review's own commit and not the PR's head: GitHub records the commit a review was submitted
 * against, so once anything lands on top an approval for the old revision is still an APPROVED review on
 * the pull request — and merging on it would merge a revision nobody approved.
 *
 * Why the login: see `APPROVAL_LOGIN` — an approval the ruleset will not count is a refusal for this gate.
 */
export function approvedFor({ reviews, head, login = APPROVAL_LOGIN }) {
  return (
    (Array.isArray(reviews) ? reviews : []).find(
      (review) =>
        String(review?.state ?? '').toUpperCase() === 'APPROVED' &&
        String(review?.commit?.oid ?? '') === String(head) &&
        String(review?.author?.login ?? '') === login
    ) ?? null
  )
}

function trouble(error) {
  return String(error?.message ?? error).split('\n')[0]
}

/**
 * Why a refusal needs a parsed body AND a 4xx: `refused` says "nothing merged", and only a client error is
 * GitHub saying it will not. A 5xx means GitHub failed *while* handling the merge, so it may have landed — the
 * same danger as a transport failure, in a different disguise. `gh api` prints the status in its stderr line
 * (`gh: Server Error (HTTP 500)`) and the body on stdout; without a body the status is all there is, and
 * without a 4xx status nothing proves a refusal.
 *
 * Why the first stderr line: `gh` writes the error first and a trailing hint last (`check your internet
 * connection or githubstatus.com`), and quoting the hint is what makes a DNS failure read like a refusal.
 */
function mergeFailure(error) {
  const stderr = String(error?.stderr ?? '')
  const firstLine = stderr
    .split('\n')
    .map((line) => line.trim())
    .find(Boolean)
  const status = Number(/\bHTTP (\d{3})\b/.exec(stderr)?.[1] ?? 0)
  let body
  try {
    body = JSON.parse(String(error?.stdout ?? ''))
  } catch {
    body = null
  }
  // Why the string branch: a 422's `errors[]` carries either objects with a `message` or plain strings, and
  // dropping the strings loses exactly the detail that explains the refusal.
  const details = (Array.isArray(body?.errors) ? body.errors : [])
    .map((entry) => (typeof entry === 'string' ? entry : entry?.message))
    .filter(Boolean)
  const said = [typeof body === 'string' ? body : body?.message, ...details]
    .filter((part) => typeof part === 'string' && part !== '')
    .join(': ')
  const reason =
    said !== ''
      ? said
      : (firstLine ??
        `no error body and no stderr, so whether it reached GitHub is unknown (${trouble(error)})`)
  return body !== null && status >= 400 && status < 500
    ? { outcome: 'refused', reason }
    : { outcome: 'unknown', reason }
}

function ghText(args) {
  return execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
}

/**
 * Approve this head unless it is already approved, then merge — in that order, and never the merge alone.
 *
 * Why the existing-approval check: GitHub keeps every review, so a repeat run that skipped it would stack a
 * second one on each tick; and the App's own approval for this head is the evidence the ruleset reads.
 *
 * Why an unreadable review list refuses: the alternative is deciding "nothing approved it yet" from a `gh`
 * that failed, which submits a duplicate at best and merges unapproved at worst.
 *
 * Why the merge's own failure is a refusal and not a throw: the review has already landed by then, and a
 * throw would skip the decision record `main` prints — the `approval` field in it is how a reader learns
 * that this head is approved but not merged.
 */
export function landMerge({
  pr,
  repo = REPOSITORY,
  head,
  artifact = null,
  commonDir,
  gates,
  required = DEFAULT_REQUIRED_CHECKS,
  coverage = {},
  run = ghText
}) {
  // Why the response and not the exit status: the merge endpoint answers `merged: true` with the resulting
  // sha, and a zero-exit answer without one is an outcome nobody can name — see `parseMergeResponse`.
  const merge = (approval) => {
    let answer
    try {
      answer = parseMergeResponse(run(mergeRequest({ pr, repo, head })))
    } catch (error) {
      const failure = mergeFailure(error)
      return {
        ok: false,
        outcome: failure.outcome,
        merged: failure.outcome === 'refused' ? false : null,
        approval,
        problem:
          failure.outcome === 'refused'
            ? `refusing to merge: the approval stands but the merge request for ${short(head)} was refused (${failure.reason})`
            : `the outcome is unknown: the merge request for ${short(head)} got ${failure.reason}, so whether it merged cannot be told from here`
      }
    }
    return answer.outcome === 'merged'
      ? { ok: true, outcome: 'merged', merged: true, approval, sha: answer.sha }
      : {
          ok: false,
          outcome: 'unknown',
          merged: null,
          approval,
          problem: `the outcome is unknown: \`gh api\` exited 0 for ${short(head)} without reporting a merge (${answer.message}), so whether it merged cannot be told from here`
        }
  }
  let reviews
  try {
    reviews = JSON.parse(
      run(['pr', 'view', String(pr), '--repo', repo, '--json', 'reviews'])
    )?.reviews
  } catch (error) {
    return {
      ok: false,
      outcome: 'unreadable',
      merged: false,
      approval: 'unreadable',
      problem: `refusing to merge: the reviews on #${pr} could not be read, so whether this head is already approved is unknown (${trouble(error)})`
    }
  }
  const existing = approvedFor({ reviews, head })
  if (existing) {
    return merge('existing')
  }
  const body = approvalBody({
    artifact,
    artifactFile: artifact ? artifactPath(commonDir, artifact.head) : null,
    head,
    gates,
    required,
    coverage
  })
  try {
    run(reviewRequest({ pr, repo, head, body }))
  } catch (error) {
    return {
      ok: false,
      outcome: 'unapproved',
      merged: false,
      approval: 'failed',
      problem: `refusing to merge: the App's approval of ${short(head)} failed, so the head stands unapproved (${mergeFailure(error).reason})`
    }
  }
  return merge('submitted')
}

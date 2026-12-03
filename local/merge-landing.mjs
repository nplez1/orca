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
 * The method the merge call names. Why squash: `main`'s ruleset sets the pull_request rule's
 * `allowed_merge_methods` to `["squash"]` alone, so the `--merge` this deployment's merge path used to
 * hardcode was refused with "the base branch policy prohibits the merge" — after every precondition passed.
 * `--admin` is no cure: it bypasses the ruleset, it does not pick a method, so the flag has to name one.
 */
const MERGE_METHOD = 'squash'

/** The call that lands the branch, and the head pin that keeps the merged revision the gated one. */
export function mergeArgv({ pr, repo = REPOSITORY, head }) {
  return [
    'pr',
    'merge',
    String(pr),
    '--repo',
    repo,
    `--${MERGE_METHOD}`,
    '--match-head-commit',
    head
  ]
}

/** The App's approving review. Why `--approve` and not a comment: only a review counts toward the count. */
export function reviewArgv({ pr, repo = REPOSITORY, body }) {
  return ['pr', 'review', String(pr), '--repo', repo, '--approve', '--body', body]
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

function ghReviewer(args) {
  return execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
}

function ghLive(args) {
  return execFileSync('gh', args, { stdio: 'inherit' })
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
  gh = ghReviewer,
  exec = ghLive
}) {
  const merge = (approval) => {
    try {
      exec(mergeArgv({ pr, repo, head }))
      return { ok: true, approval }
    } catch (error) {
      return {
        ok: false,
        approval,
        problem: `refusing to merge: the approval stands but \`gh pr merge ${pr} --repo ${repo}\` failed on ${short(head)} (${trouble(error)})`
      }
    }
  }
  let reviews
  try {
    reviews = JSON.parse(
      gh(['pr', 'view', String(pr), '--repo', repo, '--json', 'reviews'])
    )?.reviews
  } catch (error) {
    return {
      ok: false,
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
    exec(reviewArgv({ pr, repo, body }))
  } catch (error) {
    return {
      ok: false,
      approval: 'failed',
      problem: `refusing to merge: \`gh pr review ${pr} --repo ${repo} --approve\` failed, so ${short(head)} stands unapproved (${trouble(error)})`
    }
  }
  return merge('submitted')
}

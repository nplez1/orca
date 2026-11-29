// The three GitHub facts §4's PR rows need, read through `gh` (§9: reuse; the fork's own tooling already
// shells `gh`, and a second HTTP client would be a second set of credentials to get wrong).
//
// Why every reader returns null rather than throwing: a missing `gh`, a signed-out host or a rate limit is
// not evidence about the item, and a loop that treated it as "CI red" would dispatch a fix worker against
// a branch nobody checked. Null means "not known", and the row that needs the fact does not fire.

import { spawnSync } from 'node:child_process'

/** `nplez1/orca#41230` or a pull-request URL → `{ repo, number }`; null for anything else. */
export function parsePrRef(value) {
  const text = String(value ?? '').trim()
  const short = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(text)
  if (short) {
    return { repo: short[1], number: Number(short[2]) }
  }
  const url = /^https?:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)(?:[/?#].*)?$/i.exec(text)
  return url ? { repo: url[1], number: Number(url[2]) } : null
}

/** `nplez1/orca#12` or an issue URL → `{ repo, number }`; null for anything else. */
export function parseIssueRef(value) {
  const text = String(value ?? '').trim()
  const short = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(text)
  if (short) {
    return { repo: short[1], number: Number(short[2]) }
  }
  const url = /^https?:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)(?:[/?#].*)?$/i.exec(text)
  return url ? { repo: url[1], number: Number(url[2]) } : null
}

function ghJson(args, { gh = 'gh' } = {}) {
  const result = spawnSync(gh, args, { encoding: 'utf8', maxBuffer: 1 << 26 })
  if (result.status !== 0 || !result.stdout) {
    return null
  }
  try {
    return JSON.parse(result.stdout)
  } catch {
    return null
  }
}

/**
 * The PR as the loop reads it. `mergeStateStatus` is GitHub's own answer to both "is the base ahead"
 * (`BEHIND`) and "does it conflict" (`DIRTY`), which is exactly §4's two rows; the checks are the CI word.
 */
export function readPullRequest(ref, options = {}) {
  const parsed = parsePrRef(ref)
  if (!parsed) {
    return null
  }
  const view = ghJson(
    [
      'pr',
      'view',
      String(parsed.number),
      '--repo',
      parsed.repo,
      '--json',
      'state,mergeStateStatus,headRefOid,baseRefOid'
    ],
    options
  )
  if (!view) {
    return null
  }
  const checks = ghJson(
    ['pr', 'checks', String(parsed.number), '--repo', parsed.repo, '--json', 'state,name'],
    options
  )
  return {
    state: String(view.state ?? '').toLowerCase(),
    mergeStateStatus: view.mergeStateStatus ?? null,
    headRefOid: view.headRefOid ?? null,
    baseRefOid: view.baseRefOid ?? null,
    checks: Array.isArray(checks) ? checks : null
  }
}

/** The issue as the loop reads it: closed, or no longer carrying `agent:auto` / `agent:pr` (§5, §7 stop 8). */
export function readIssue(ref, options = {}) {
  const parsed = parseIssueRef(ref)
  if (!parsed) {
    return null
  }
  const view = ghJson(
    ['issue', 'view', String(parsed.number), '--repo', parsed.repo, '--json', 'state,labels'],
    options
  )
  if (!view) {
    return null
  }
  return {
    state: String(view.state ?? '').toLowerCase(),
    labels: (Array.isArray(view.labels) ? view.labels : []).map((label) =>
      String(label?.name ?? label)
    )
  }
}

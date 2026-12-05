// The two GitHub listings the local-patch check intersects its series with: the fork's own open pull
// requests, and the ones this fork opened against upstream — the second being the only way a `local(`
// commit can reach upstream's line, so its absence was the half of `LOCAL-PATCHES.md` § Rules that
// nothing enforced.
//
// Why a sibling module and not a longer check: `local/check-local-patch-overlap.mjs` was over the
// `.mjs` line budget once the base split landed, and the repo's rule is to split a fork-owned file
// rather than exempt it. The check re-exports these, so its own surface is unchanged.
//
// Everything here is a reader: it answers, or it throws. A pull request that cannot be read is one
// whose overlap is unknown, and a listing that comes back short is "cannot tell", never a clean result.
import { execFileSync } from 'node:child_process'

/** Which repository the fork's own pull requests live on. */
export const REPO = 'nplez1/orca'
/** Where an upstream-bound pull request lives, which is where the rule says a patch could leak. */
export const UPSTREAM = 'stablyai/orca'
/** This fork's GitHub owner: the head owner a pull request must belong to when it is read upstream. */
export const FORK_OWNER = 'nplez1'
/** Without an explicit limit `gh pr list` answers with 30, so the 31st open PR would be invisible. */
export const PULL_LIST_LIMIT = 300
/** GitHub's search API pages at 100, so a larger upstream result set cannot be read in one run. */
export const SEARCH_PAGE_LIMIT = 100
/** The pull-request files endpoint stops here, so a PR above it cannot have its list verified. */
export const REST_FILES_CAP = 3000

export function ghRunner(root) {
  return (args) =>
    execFileSync('gh', args, {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe']
    })
}

/**
 * A pull request's changed paths. Tolerant of both shapes it arrives in — GitHub's `{ path }` entries
 * and the strings this module normalises them to — because a mismatch here intersects nothing, and an
 * empty intersection is this check's pass.
 */
export function changedPaths(pull) {
  return [
    ...new Set(
      (pull?.files ?? [])
        .map((entry) => (typeof entry === 'string' ? entry : entry?.path))
        .filter(Boolean)
    )
  ].sort()
}

function completeFiles({ number, repo, runGh, expected }) {
  // Why the REST listing and not `gh pr diff`: GitHub refuses the diff media type above ~300 files, so
  // a large PR would read as unverifiable for as long as it is open. This endpoint pages up to 3000.
  const answered = runGh([
    'api',
    '--paginate',
    `repos/${repo}/pulls/${number}/files?per_page=100`,
    '--jq',
    '.[].filename'
  ])
  const files = [
    ...new Set(
      answered
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
    )
  ].sort()
  if (files.length !== expected) {
    throw new Error(
      `PR #${number} reports ${expected} changed file(s) and GitHub listed ${files.length}, so its file list cannot be verified${expected > REST_FILES_CAP ? ` (the listing stops at ${REST_FILES_CAP})` : ''}`
    )
  }
  return files
}

/**
 * One pull request as this check reads it, from whichever listing produced it.
 *
 * Every unreadable answer throws rather than being skipped: a PR that cannot be read is a PR whose
 * overlap is unknown, and dropping it would report the obstacle as a clean result. The base is the one
 * field that decides which rule applies, so a pull request without one is refused here rather than
 * classified by a guess.
 */
function pullFrom({ pull, repo, runGh }) {
  const number = Number(pull?.number)
  if (!Number.isInteger(number) || number <= 0) {
    throw new Error(`a listing answered a pull request with no number: ${JSON.stringify(pull)}`)
  }
  const baseRefName = String(pull.baseRefName ?? '').trim()
  if (baseRefName === '') {
    throw new Error(
      `PR #${number} on ${repo} answered no base branch, so whether the fork line is its base cannot be answered`
    )
  }
  const expected = Number(pull.changedFiles)
  if (!Number.isInteger(expected) || expected < 0) {
    throw new Error(
      `the listing answered no changedFiles for PR #${number}, so its file list cannot be verified`
    )
  }
  const listed = changedPaths(pull)
  return {
    number,
    repo,
    baseRefName,
    headRefName: pull.headRefName ?? '',
    headRefOid: pull.headRefOid ?? '',
    files: listed.length === expected ? listed : completeFiles({ number, repo, runGh, expected })
  }
}

/** The OPEN pull requests on this repository, each with its base and every file it changes. */
export function readOpenPulls({ root = ROOT, repo = REPO, runGh = ghRunner(root) } = {}) {
  const pulls = JSON.parse(
    runGh([
      'pr',
      'list',
      '--repo',
      repo,
      '--state',
      'open',
      '--limit',
      String(PULL_LIST_LIMIT),
      '--json',
      'number,baseRefName,headRefName,headRefOid,changedFiles,files'
    ])
  )
  if (!Array.isArray(pulls)) {
    throw new Error('gh pr list did not answer with a list of pull requests')
  }
  // Why fail here rather than report: at the cap, the list itself may be missing open PRs, which is the
  // same false pass as a truncated file field one level down.
  if (pulls.length >= PULL_LIST_LIMIT) {
    throw new Error(
      `the open PR list hit its --limit ${PULL_LIST_LIMIT}, so older open PRs were not read`
    )
  }
  return pulls.map((pull) => pullFrom({ pull, repo, runGh }))
}

/**
 * The OPEN pull requests on upstream whose head branch belongs to this fork — the leak path the rule
 * names.
 *
 * Why a search and not a listing: `stablyai/orca` has thousands of open pull requests (4516 on
 * 2026-12-04), so enumerating them to discard all but a handful would cost ~46 paginated calls every
 * run. Two documented searches narrow it — `author:<owner>` and `head:<owner>` — and the answers are
 * unioned and then verified against each pull request's head repository, because the qualifiers are a
 * narrowing and the head owner is the invariant: a branch of this fork is the only head that can carry
 * a `local(` commit upstream. A result larger than one search page, or a search GitHub reported as
 * incomplete, is cannot-tell rather than a partial read.
 */
export function readUpstreamPulls({
  root = ROOT,
  upstream = UPSTREAM,
  owner = FORK_OWNER,
  runGh = ghRunner(root)
} = {}) {
  const numbers = new Set()
  for (const qualifier of ['author', 'head']) {
    const answered = JSON.parse(
      runGh([
        'api',
        `search/issues?q=repo:${upstream}+type:pr+state:open+${qualifier}:${owner}&per_page=${SEARCH_PAGE_LIMIT}`
      ])
    )
    const total = Number(answered?.total_count)
    if (!Number.isInteger(total) || total < 0) {
      throw new Error(
        `the upstream ${qualifier}:${owner} search answered no total_count, so its pull requests are unknown`
      )
    }
    // Why: a timed-out search returns partial items with a total that matches them, so the count guard
    // below cannot see the gap.
    if (answered?.incomplete_results === true) {
      throw new Error(
        `the upstream ${qualifier}:${owner} search reported incomplete results, so its pull requests are unknown`
      )
    }
    if (total > SEARCH_PAGE_LIMIT) {
      throw new Error(
        `upstream answered ${total} open pull requests for ${qualifier}:${owner}, more than the ${SEARCH_PAGE_LIMIT} one search page returns, so they were not all read`
      )
    }
    const listed = (answered.items ?? [])
      .map((item) => Number(item?.number))
      .filter((number) => Number.isInteger(number) && number > 0)
    if (listed.length !== total) {
      throw new Error(
        `the upstream ${qualifier}:${owner} search counted ${total} pull request(s) and listed ${listed.length}, so the two disagree`
      )
    }
    for (const number of listed) {
      numbers.add(number)
    }
  }
  const pulls = []
  for (const number of [...numbers].sort((left, right) => left - right)) {
    const viewed = JSON.parse(
      runGh([
        'pr',
        'view',
        String(number),
        '--repo',
        upstream,
        '--json',
        'number,baseRefName,headRefName,headRefOid,headRepositoryOwner,changedFiles,files'
      ])
    )
    // The search is a narrowing, so this is where "a branch of this fork" is actually decided.
    if (viewed?.headRepositoryOwner?.login !== owner) {
      continue
    }
    pulls.push(pullFrom({ pull: viewed, repo: upstream, runGh }))
  }
  return pulls
}

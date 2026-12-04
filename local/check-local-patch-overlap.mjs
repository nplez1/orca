#!/usr/bin/env node
/**
 * An open PR branch may not change a file a local patch owns (`LOCAL-PATCHES.md` § Rules).
 *
 * That rule has been prose since the fork began, and prose does not fail. It cost a real conflict in
 * PR #520: the branch was cut from `main`, a local patch carrying the same rule then landed on `main`,
 * and the merge produced a conflict, a rebase and a full re-review round on a branch already reviewed
 * twice. This check says so before the merge is attempted.
 *
 * What counts as a local patch: a commit reachable from the fork line whose subject begins `local(`,
 * the prefix that section mandates and that `.husky/commit-msg` and `local/open-pr.mjs` both read. Its
 * files are the paths it changed, read with `--no-renames` so both sides of a rename count. The whole
 * series counts rather than a recent window: a patch on `main` is permanent, so the file it owns stays
 * owned, and a window would make the answer depend on the day it was asked. `LOCAL-PATCHES.md`'s prose
 * entries name anchors for only a subset of those files, so the commit prefix is the ruler.
 *
 * Which rule applies is decided by the pull request's **base**, because that is what decides whether the
 * patches are in the branch at all:
 *
 *   - **Base is the fork line** (the fork's own default branch, resolved — see `resolveLineRef`). Here
 *     the merge base with that line is meaningful: a patch that landed after it is not in the branch,
 *     so the two sides disagree about the file today (the #520 shape, exit 1, remedy "rebase"); a
 *     patch the base already carries is an ordinary edit on top of the fork's hunks, printed under
 *     "already carried" and not a failure. Failing that class would make this red every day a fork PR
 *     is open, and a check that is always red is not run.
 *   - **Base is anything else** — an upstream-bound branch, or a fork branch off a non-default base.
 *     There is no merge-base test to make, because that base carries no local patch at all: the PR's
 *     diff would take the file upstream without the fork's change and the next sync would land the
 *     disagreement. **Any** overlap is therefore a finding, and every finding names the base that made
 *     it one, so the two rules are distinguishable without reading this file.
 *   - **An unreadable base is cannot-tell** (exit 2). This is the case where guessing is worst: the base
 *     is the only thing that says which rule to apply.
 *
 * Fork-based pull requests are read from `nplez1/orca`; upstream-bound ones live on `stablyai/orca`, so
 * they are found with one search for open pull requests whose head is this fork (`head:nplez1`) and then
 * read individually — the upstream repository has thousands of open PRs and enumerating them to throw
 * almost all away would make every run slow.
 *
 * Closed and merged pull requests are not candidates: a merged branch's files are in `main` already, so
 * the disagreement it could cause has either happened or not, and flagging it forever would make this
 * useless. A file both sides changed is a finding whatever the hunks would do — the rule is file
 * ownership, and a silent disagreement about one is worse than a conflict that announces itself.
 *
 * An empty intersection is a pass and costs one `git log`, two listings and one fetch of the fork line.
 * The file list is verified rather than trusted: `gh pr list` reports how many files a PR changes but
 * asks GitHub for at most 100 of them, so a short or oddly-shaped list is completed by paging the
 * pull-request files endpoint, and is "cannot tell" when the two still disagree — a truncated list would
 * hide a finding.
 *
 *   node local/check-local-patch-overlap.mjs               report
 *   node local/check-local-patch-overlap.mjs --json        the same facts as JSON
 *   node local/check-local-patch-overlap.mjs --line <ref>  judge a fork line other than origin's default
 *
 * Exit codes are the contract: 0 no open branch changes a file a local patch owns, 1 one does, 2 cannot
 * tell. "Cannot tell" is not a pass — no `gh`, no fork line, a shallow clone (whose `git log` reads the
 * series short), an empty series, an unverifiable file list, an unreadable pull request base or an
 * unknown merge base all exit 2 rather than report a clean intersection.
 *
 * Not covered, deliberately: a PR-side rename reports only its new path, so a patch-owned file moved to
 * a fresh name does not intersect; and the upstream search is scoped to this fork's head owner, so a
 * pull request opened upstream from an account this fork does not push with would not be seen.
 *
 * Wiring it into the family later is one row in `local/ci-health-report.mjs`'s `CHECKS`, `{ name:
 * 'check-local-patch-overlap', script: 'local/check-local-patch-overlap.mjs' }`. It is not wired here
 * because that lane runs from a depth-1 checkout, which this check refuses rather than judge.
 */
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { FORK_LINE_REFS } from './fork-owned-paths.mjs'

const ROOT = resolve(import.meta.dirname, '..')
const REPO = 'nplez1/orca'
/** Where an upstream-bound pull request lives, which is where the rule says a patch could leak. */
const UPSTREAM = 'stablyai/orca'
/** This fork's GitHub owner: the head-owner the upstream search is scoped to. */
const FORK_OWNER = 'nplez1'
/** The subject prefix `LOCAL-PATCHES.md` § Rules mandates for a fork-only commit. */
export const LOCAL_PATCH_PREFIX = 'local('
/** Without an explicit limit `gh pr list` answers with 30, so the 31st open PR would be invisible. */
export const PULL_LIST_LIMIT = 300
/** GitHub's search API pages at 100, so a larger upstream result set cannot be read in one run. */
export const SEARCH_PAGE_LIMIT = 100
/** The pull-request files endpoint stops here, so a PR above it cannot have its list verified. */
export const REST_FILES_CAP = 3000
/** Records from `git log --format`; a patch subject cannot contain either byte. */
const RECORD = '\x1e'
const FIELD = '\x1f'

function usage() {
  return 'usage: node local/check-local-patch-overlap.mjs [--json] [--line <ref>]'
}

export function parseArgs(argv) {
  const options = { json: false, line: null }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--json') {
      options.json = true
    } else if (arg === '--line') {
      options.line = argv[(index += 1)] ?? null
      if (!options.line) {
        throw new Error('--line needs a revision')
      }
    } else if (arg === '--help' || arg === '-h') {
      console.log(usage())
      process.exit(0)
    } else {
      throw new Error(`unknown argument: ${arg}`)
    }
  }
  return options
}

/** `local(merge)` → `merge`, so a finding can say which area of the series owns the file. */
export function localPatchArea(subject) {
  const match = /^local\(([^)]*)\)/.exec(String(subject ?? '').trim())
  return match ? match[1].trim() : ''
}

/**
 * `git log --grep '^local(' --name-only --format=<RECORD>%H<FIELD>%s` → one record per commit.
 *
 * Strict about the record shape: a commit whose header cannot be read would otherwise contribute no
 * files, which reads exactly like a patch that touched nothing.
 */
export function parseLocalPatchLog(logText) {
  const patches = []
  for (const chunk of String(logText ?? '').split(RECORD)) {
    if (chunk.trim() === '') {
      continue
    }
    const [header, ...pathLines] = chunk.split('\n')
    const [shaField, ...subjectFields] = header.split(FIELD)
    const sha = (shaField ?? '').trim()
    const subject = subjectFields.join(FIELD).trim()
    if (!/^[0-9a-f]{7,40}$/.test(sha) || subject === '') {
      throw new Error(`unparseable local-patch record: "${header.trim().slice(0, 120)}"`)
    }
    patches.push({
      sha,
      subject,
      area: localPatchArea(subject),
      files: pathLines.map((line) => line.trim()).filter(Boolean)
    })
  }
  return patches
}

function gitRunner(root) {
  return (args) =>
    execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe']
    })
}

function ghRunner(root) {
  return (args) =>
    execFileSync('gh', args, {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe']
    })
}

function commitPresent(runGit, revision) {
  try {
    runGit(['cat-file', '-e', `${revision}^{commit}`])
    return true
  } catch {
    return false
  }
}

/** The first fork-line ref that resolves, so a stale `origin/main` cannot silently stand in for `main`. */
export function forkLineRef(runGit) {
  // Why `symbolic-ref` first: the remote's own default branch, which is the resolved answer rather
  // than this file's guess at it.
  try {
    const head = runGit(['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']).trim()
    const resolved = head.replace(/^refs\/remotes\/origin\//, '')
    if (resolved !== '' && resolved !== head) {
      const ref = `refs/remotes/origin/${resolved}`
      runGit(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])
      return ref
    }
  } catch {
    // No `origin/HEAD` in this clone: fall through to the list.
  }
  for (const ref of FORK_LINE_REFS) {
    try {
      runGit(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])
      return ref
    } catch {
      continue
    }
  }
  return null
}

/** `refs/remotes/origin/main` → `main`, which is the name the compare API takes. */
export function branchNameFor(ref) {
  const match = /^(?:refs\/remotes\/[^/]+\/|refs\/heads\/)(.+)$/.exec(String(ref ?? ''))
  return match ? match[1] : String(ref ?? '')
}

/** The fork line to judge: `--line` when given, else the first of `FORK_LINE_REFS` that resolves. */
/**
 * The fork line to judge: `--line` when given, else `origin`'s own default branch, else the first of
 * `FORK_LINE_REFS` that resolves.
 *
 * Why the remote's default and not the literal `main`: which branch this fork's line is on is a fact
 * about the remote, and a check that hard-codes it would silently judge the wrong branch after a rename
 * — the 2026-11-09 rename of `nplez1/main` to `main` is exactly that hazard. `refs/remotes/origin/HEAD`
 * is git's own record of it, written by `git clone` and repairable with `git remote set-head`; a clone
 * without it falls back to the list, which is still `origin/main` first.
 */
export function resolveLineRef(runGit, line = null) {
  if (line) {
    try {
      runGit(['rev-parse', '--verify', '--quiet', '--end-of-options', `${String(line)}^{commit}`])
      return line
    } catch {
      throw new Error(`--line ${String(line)} is not a commit in this clone`)
    }
  }
  const ref = forkLineRef(runGit)
  if (ref === null) {
    throw new Error(`no fork line ref resolves (${FORK_LINE_REFS.join(', ')})`)
  }
  return ref
}

/**
 * Fetch the fork line before judging it.
 *
 * Why: the case this check exists for is a patch that landed on `main`, and a clone whose `origin/main`
 * has not been fetched since does not carry it — so the check would pass on exactly the branch that
 * patch is about to collide with. One fetch is cheaper than a stale pass, and it is the same live read
 * `local/branch-status.mjs` makes. A local ref is left alone; a `--line` that is itself a
 * remote-tracking ref is still refreshed, because it is the live line either way.
 */
export function refreshForkLine({ line, runGit }) {
  const tracked = /^refs\/remotes\/([^/]+)\//.exec(String(line ?? ''))
  if (!tracked) {
    return false
  }
  // Why the `+`: a bare refspec is refused as a non-fast-forward update, so a force-pushed fork line
  // would make every run after it exit 2 until someone fetched by hand.
  try {
    runGit(['fetch', '--quiet', '--no-tags', tracked[1], `+${branchNameFor(line)}:${line}`])
    return true
  } catch (error) {
    throw new Error(
      `could not refresh ${line} from ${tracked[1]} (${firstLine(error)}), so the patch series may be stale`
    )
  }
}

/**
 * The whole local patch series, as `{ ref, sha, patches }`.
 *
 * Why an empty series throws: `main` always carries `local(...)` commits, so zero of them means the ref
 * or the format is wrong, and a ruler that measures nothing must not report a clean intersection. Why a
 * shallow clone throws: `git log` there reads only the tip, so the series comes back short and a
 * shallow tip that happens to be a `local(...)` commit would look like a whole one-commit series.
 */
export function readLocalPatches({ root = ROOT, line = null, runGit = gitRunner(root) } = {}) {
  if (runGit(['rev-parse', '--is-shallow-repository']).trim() === 'true') {
    throw new Error(
      'this clone is shallow, so the fork line carries only its recent commits and the patch series would be read short'
    )
  }
  const ref = resolveLineRef(runGit, line)
  const sha = runGit(['rev-parse', '--verify', `${ref}^{commit}`]).trim()
  // Why the git config: a quoted non-ASCII path never matches gh's raw one, and a signature line would
  // be parsed as a path. Both turn a real overlap into a silent miss.
  const logText = runGit([
    '-c',
    'core.quotePath=false',
    'log',
    '--grep',
    `^${LOCAL_PATCH_PREFIX}`,
    '--basic-regexp',
    '--no-show-signature',
    '--no-renames',
    '--name-only',
    `--format=${RECORD}%H${FIELD}%s`,
    ref
  ])
  // Why the subject test as well as --grep: git greps the whole message, so a body line beginning
  // `local(` is not the prefix the rule is about (one `docs(fork):` commit on `main` matches that way).
  // Why a merge commit contributes no paths: `git log --name-only` shows none for a merge, and a sync
  // merge's first-parent diff is upstream's own work rather than a fork hunk.
  const patches = parseLocalPatchLog(logText).filter((patch) =>
    patch.subject.startsWith(LOCAL_PATCH_PREFIX)
  )
  if (patches.length === 0) {
    throw new Error(
      `no ${LOCAL_PATCH_PREFIX}…) commit is reachable from ${ref}, so nothing was judged`
    )
  }
  return { ref, sha, patches }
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
 * run. `head:<owner>` is GitHub's own head-owner qualifier and answers this directly; the result is
 * then read per pull request, so its base and files are the same facts the fork listing gives. A result
 * larger than one search page is cannot-tell rather than a partial read — if that qualifier were ever
 * ignored, the guard turns a silent miss into a visible exit 2.
 */
export function readUpstreamPulls({
  root = ROOT,
  upstream = UPSTREAM,
  owner = FORK_OWNER,
  runGh = ghRunner(root)
} = {}) {
  const answered = JSON.parse(
    runGh([
      'api',
      `search/issues?q=repo:${upstream}+type:pr+state:open+head:${owner}&per_page=${SEARCH_PAGE_LIMIT}`
    ])
  )
  const total = Number(answered?.total_count)
  if (!Number.isInteger(total) || total < 0) {
    throw new Error(`the upstream search answered no total_count, so its pull requests are unknown`)
  }
  if (total > SEARCH_PAGE_LIMIT) {
    throw new Error(
      `upstream answered ${total} open pull requests headed by ${owner}, more than the ${SEARCH_PAGE_LIMIT} one search page returns, so they were not all read`
    )
  }
  const numbers = (answered.items ?? [])
    .map((item) => Number(item?.number))
    .filter((number) => Number.isInteger(number) && number > 0)
  if (numbers.length !== total) {
    throw new Error(
      `the upstream search counted ${total} pull request(s) and listed ${numbers.length}, so the two disagree`
    )
  }
  return numbers.map((number) =>
    pullFrom({
      pull: JSON.parse(
        runGh([
          'pr',
          'view',
          String(number),
          '--repo',
          upstream,
          '--json',
          'number,baseRefName,headRefName,headRefOid,changedFiles,files'
        ])
      ),
      repo: upstream,
      runGh
    })
  )
}

function isAncestor(runGit, sha, of) {
  try {
    runGit(['merge-base', '--is-ancestor', sha, of])
    return true
  } catch (error) {
    if (error?.status === 1) {
      return false
    }
    throw new Error(
      `git could not compare ${sha.slice(0, 11)} with ${of.slice(0, 11)} (${firstLine(error)}) — fetch that commit and re-run`
    )
  }
}

/**
 * The commit a pull request branched from, and the local patches it therefore does not carry.
 *
 * Why the merge base and not `baseRefOid`: GitHub reports the base branch's *current* tip, which
 * includes patches landed after the branch was cut, so it would call every overlapping patch already
 * carried. The branch's own head is the only honest answer: locally when the clone has it, else
 * GitHub's compare API, which is one call for a PR that already has an overlap and none otherwise.
 */
export function createPendingResolver({ line, repo = REPO, runGit, runGh, patches = [] }) {
  const lineBranch = branchNameFor(line)
  const contained = new Map()
  const series = patches.map((patch) => patch.sha)
  const baseFor = (pull) => {
    const head = pull.headRefOid
    if (!head) {
      throw new Error('gh pr list answered no head commit')
    }
    if (commitPresent(runGit, head)) {
      return runGit(['merge-base', line, head]).trim()
    }
    const answer = JSON.parse(runGh(['api', `repos/${repo}/compare/${lineBranch}...${head}`]))
    const base = answer?.merge_base_commit?.sha
    if (typeof base !== 'string' || base === '') {
      throw new Error('the compare API answered no merge base')
    }
    return base
  }
  return (pull, relevant = series) => {
    const base = baseFor(pull)
    const pending = new Set()
    for (const sha of relevant) {
      const key = `${base}:${sha}`
      if (!contained.has(key)) {
        contained.set(key, isAncestor(runGit, sha, base))
      }
      if (!contained.get(key)) {
        pending.add(sha)
      }
    }
    return { base, pending }
  }
}

function hasNoResolver() {
  throw new Error('judgeOverlap needs a pendingFor(pull) resolver')
}

/**
 * The intersection, as findings an operator can act on: one entry per (pull request, file), naming the
 * patches that own the file and the base that decided the rule.
 *
 * `forkBase` is `{ repo, branch }` — the fork's own line, resolved by the caller. A pull request based on
 * it inherits the patches its base already carries, so `pendingFor(pull, relevant)` splits them:
 * `{ base, pending }` is the commit the branch forked from and the patch shas that landed after it, and a
 * file every owning patch already covers goes to `carried` rather than `findings`. Any other base carries
 * no patch at all, so every overlapping file there is a finding and no merge base is asked for.
 */
export function judgeOverlap({
  patches = [],
  pulls = [],
  pendingFor = null,
  forkBase = null
} = {}) {
  if (typeof pendingFor !== 'function') {
    hasNoResolver()
  }
  if (!forkBase || !forkBase.repo || !forkBase.branch) {
    throw new Error('judgeOverlap needs the fork base ({ repo, branch }) to tell the rules apart')
  }
  const owners = new Map()
  for (const patch of patches) {
    for (const file of patch.files) {
      const list = owners.get(file) ?? []
      list.push(patch)
      owners.set(file, list)
    }
  }
  const forkLine = `${forkBase.repo}#${forkBase.branch}`
  const findings = []
  const carried = []
  for (const pull of [...pulls].sort((left, right) => left.number - right.number)) {
    const files = changedPaths(pull).filter((file) => owners.has(file))
    if (files.length === 0) {
      continue
    }
    const onForkLine = pull.repo === forkBase.repo && pull.baseRefName === forkBase.branch
    const entry = {
      number: pull.number,
      repo: pull.repo ?? forkBase.repo,
      headRefName: pull.headRefName ?? '',
      baseRefName: pull.baseRefName ?? '',
      basis: onForkLine ? 'fork-line' : 'foreign-base'
    }
    if (!onForkLine) {
      // Why every overlapping file fails here: this base carries no local patch, so the branch's diff
      // would take the file upstream without the fork's change.
      findings.push({
        ...entry,
        base: `${entry.repo}#${pull.baseRefName ?? '?'}`,
        forkLine,
        files: files.map((file) => ({ file, patches: owners.get(file), carried: 0 }))
      })
      continue
    }
    const relevant = [
      ...new Set(files.flatMap((file) => owners.get(file).map((patch) => patch.sha)))
    ]
    const { base, pending } = pendingFor(pull, relevant)
    const late = []
    const settled = []
    for (const file of files) {
      const owning = owners.get(file)
      const pendingHere = owning.filter((patch) => pending.has(patch.sha))
      if (pendingHere.length > 0) {
        late.push({ file, patches: pendingHere, carried: owning.length - pendingHere.length })
      } else {
        settled.push({ file, patches: owning })
      }
    }
    if (late.length > 0) {
      findings.push({ ...entry, base, forkLine, files: late })
    }
    if (settled.length > 0) {
      carried.push({ ...entry, base, forkLine, files: settled })
    }
  }
  const countFiles = (entries) => entries.reduce((total, entry) => total + entry.files.length, 0)
  return {
    patches: patches.length,
    patchFiles: owners.size,
    pulls: pulls.length,
    forkLineBased: pulls.filter(
      (pull) => pull.repo === forkBase.repo && pull.baseRefName === forkBase.branch
    ).length,
    forkLine,
    fileCount: countFiles(findings),
    carriedCount: countFiles(carried),
    findings,
    carried
  }
}

/** How many files one PR may list before the rest are counted rather than printed. */
const FILES_PER_PULL = 10
const PATCHES_PER_FILE = 3

function describePull(entry, lines) {
  const branch = entry.headRefName ? ` (${entry.headRefName})` : ''
  const base =
    entry.basis === 'fork-line'
      ? `, forked from ${String(entry.base).slice(0, 11)},`
      : `, based on ${entry.base},`
  lines.push(
    `PR #${entry.number}${branch}${base} changes ${entry.files.length} file(s) a local patch owns:`
  )
  for (const file of entry.files.slice(0, FILES_PER_PULL)) {
    lines.push(`  ${file.file}`)
    for (const patch of file.patches.slice(0, PATCHES_PER_FILE)) {
      lines.push(`    patch ${patch.sha.slice(0, 11)} ${patch.subject}`)
    }
    if (file.patches.length > PATCHES_PER_FILE) {
      lines.push(`    …and ${file.patches.length - PATCHES_PER_FILE} more patch(es)`)
    }
    if (file.carried > 0) {
      lines.push(`    (the branch already carries ${file.carried} other patch(es) on this file)`)
    }
  }
  if (entry.files.length > FILES_PER_PULL) {
    lines.push(`  …and ${entry.files.length - FILES_PER_PULL} more file(s)`)
  }
}

const REMEDY = {
  'fork-line': [
    '    those patches landed after the branch was cut, so the branch and the fork line disagree about',
    '    these files now — rebase the branch onto the fork line, where the patches already are'
  ],
  'foreign-base': [
    '    that base is not the fork line, so it carries none of those patches: landing this PR would',
    '    take these files upstream without the fork\u2019s change and the next sync would land the',
    '    disagreement — keep that file out of this PR\u2019s diff, or open the PR against the fork instead'
  ]
}

export function describeVerdict(verdict) {
  const line = verdict.lineSha
    ? `${verdict.line}@${String(verdict.lineSha).slice(0, 11)}`
    : String(verdict.line ?? 'the fork line')
  const offLine = verdict.pulls - (verdict.forkLineBased ?? verdict.pulls)
  const apart = offLine > 0 ? ` (${offLine} based elsewhere, where any overlap fails)` : ''
  const scope = `${verdict.patches} local patch(es) touch ${verdict.patchFiles} file(s); ${verdict.pulls} open PR(s) were read against ${line}${apart}`
  const lines = []
  if (verdict.findings.length > 0) {
    lines.push(`local patch ownership: ${verdict.fileCount} file(s) an open PR branch owns`, '')
    for (const entry of verdict.findings) {
      describePull(entry, lines)
      lines.push(...(REMEDY[entry.basis] ?? REMEDY['fork-line']), '')
    }
  } else {
    lines.push(
      `local patch ownership: pass — ${scope}, and no open branch owns a file a patch owns.`
    )
    if (verdict.carried.length > 0) {
      lines.push('')
    }
  }
  if (verdict.carried.length > 0) {
    lines.push(
      verdict.findings.length > 0
        ? `already carried, not a disagreement (${verdict.carriedCount} file(s)):`
        : `already carried by ${verdict.carried.length} PR(s) off the fork line, which is an ordinary edit on top of the fork's hunks:`
    )
    for (const entry of verdict.carried) {
      describePull(entry, lines)
      lines.push('')
    }
  }
  if (verdict.findings.length > 0) {
    lines.push(
      'LOCAL-PATCHES.md § Rules: a local patch may only touch files that no PR branch owns. Land the PR',
      'before the patch, or rebase the branch onto the fork line where the patch already is, so the fork',
      'and the branch cannot carry two versions of one file.'
    )
  }
  return lines.join('\n')
}

function firstLine(error) {
  const text = error instanceof Error ? error.message : String(error)
  return text.split('\n')[0].trim()
}

/** The whole check, so a test can drive it against fixtures. Returns the exit code. */
export function main(argv = process.argv.slice(2), deps = {}) {
  const options = parseArgs(argv)
  const root = deps.root ?? ROOT
  const repo = deps.repo ?? REPO
  const runGit = deps.runGit ?? gitRunner(root)
  const runGh = deps.runGh ?? ghRunner(root)
  const log = deps.log ?? ((line) => console.log(line))
  const error = deps.error ?? ((line) => console.error(line))
  let verdict
  try {
    const line = resolveLineRef(runGit, options.line)
    refreshForkLine({ line, runGit })
    const { ref, sha, patches } = readLocalPatches({ root, line, runGit })
    // Why both listings: the fork's own pull requests are the branch-versus-patch case, and the ones
    // opened against upstream from this fork are the leak the rule writes its warning about.
    const pulls = [
      ...readOpenPulls({ root, repo, runGh }),
      ...(deps.upstreamPulls ?? readUpstreamPulls({ root, runGh }))
    ]
    const resolvePending =
      deps.pendingFor ?? createPendingResolver({ line: ref, repo, runGit, runGh, patches })
    // Why the wrapper: an unresolved merge base or an unanswerable ancestry question is about one pull
    // request, and the operator has to know which one before it means anything.
    const pendingFor = (pull, relevant) => {
      try {
        return resolvePending(pull, relevant)
      } catch (caught) {
        const branch = pull.headRefName ? ` (${pull.headRefName})` : ''
        throw new Error(`PR #${pull.number}${branch}: ${firstLine(caught)}`)
      }
    }
    verdict = {
      line: ref,
      lineSha: sha,
      ...judgeOverlap({
        patches,
        pulls,
        pendingFor,
        forkBase: { repo, branch: branchNameFor(ref) }
      })
    }
  } catch (caught) {
    const reason = firstLine(caught)
    error(`local patch ownership: cannot tell — ${reason}`)
    if (options.json) {
      log(JSON.stringify({ verdict: 'unknown', reason }, null, 2))
    }
    return 2
  }
  if (options.json) {
    log(
      JSON.stringify(
        { verdict: verdict.findings.length > 0 ? 'overlap' : 'pass', ...verdict },
        null,
        2
      )
    )
  } else {
    log(describeVerdict(verdict))
  }
  return verdict.findings.length > 0 ? 1 : 0
}

if (
  process.argv[1] &&
  existsSync(process.argv[1]) &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  // Why: an uncaught throw exits 1, the same code as "a branch predates a patch", so a crash must
  // report 2 (cannot tell) instead of masquerading as a finding.
  try {
    process.exit(main())
  } catch (error) {
    console.error(`local patch ownership: cannot tell — ${firstLine(error)}`)
    process.exit(2)
  }
}

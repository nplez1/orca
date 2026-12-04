#!/usr/bin/env node
/**
 * An open PR branch may not change a file a local patch touches (`LOCAL-PATCHES.md` § Rules).
 *
 * That rule has been prose since the fork began, and prose does not fail. It cost a real conflict in
 * PR #520: the branch and `main` carried the same rule, which produced a conflict, a rebase and a full
 * re-review round on a branch that had already been reviewed twice. Nothing said so before the merge
 * was attempted, which is the whole of this check's job.
 *
 * What counts as a local patch: a commit reachable from the fork line whose subject begins `local(`,
 * the prefix that section mandates and that `.husky/commit-msg` and `local/open-pr.mjs` both read. Its
 * files are the paths the commit changed, read with `--no-renames` so both sides of a rename count. The
 * whole series counts rather than a recent window: a patch on `main` is permanent, so the file it owns
 * stays owned however old the commit is, and a window would make the answer depend on the day it was
 * asked. `LOCAL-PATCHES.md`'s 102 entries are prose with `Anchor:` lines naming a subset of those files,
 * so they are not the ruler — the commit prefix is the only machine-readable mark this fork has.
 *
 * Closed and merged pull requests are not candidates: a merged branch's files are in `main` already, so
 * the disagreement it could cause has either happened or not, and flagging it forever would make this
 * useless. A file both sides changed is a finding whether or not the hunks would merge cleanly, because
 * the rule is about ownership of the file and a silent disagreement about one is worse than a conflict
 * that announces itself.
 *
 * An empty intersection is a pass and costs one `git log`, one `gh pr list` and no per-PR diffs — with
 * one exception: `gh pr list` asks GitHub for at most 100 files per pull request (measured 2026-12-04:
 * upstream #57091 reports 100 of its 2132 changed files), so a PR listing at that cap is completed with
 * one `gh pr diff --name-only`. A truncated listing would hide a finding, and a check that cannot see a
 * file must not call the file clean.
 *
 *   node local/check-local-patch-overlap.mjs               report
 *   node local/check-local-patch-overlap.mjs --json        the same facts as JSON
 *   node local/check-local-patch-overlap.mjs --line <ref>  judge a fork line other than origin/main
 *
 * Exit codes are the contract: 0 no overlap, 1 an open PR changes a file a local patch owns, 2 cannot
 * tell. "Cannot tell" is not a pass — a missing `gh`, an unresolvable fork line, an empty patch series
 * or a file listing that could not be completed must never read as a clean intersection.
 *
 * Wiring it into the family later is one row in `local/ci-health-report.mjs`'s `CHECKS`, `{ name:
 * 'check-local-patch-overlap', script: 'local/check-local-patch-overlap.mjs' }`. It is left out of that
 * list here on purpose: the check exits 2 when `gh` is unreachable, and a harness fault must not turn
 * the daily health issue red before the gate that would act on it exists.
 */
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { FORK_LINE_REFS } from './fork-owned-paths.mjs'

const ROOT = resolve(import.meta.dirname, '..')
const REPO = 'nplez1/orca'
/** The subject prefix `LOCAL-PATCHES.md` § Rules mandates for a fork-only commit. */
export const LOCAL_PATCH_PREFIX = 'local('
/** `gh pr list`'s file field is capped here; a listing at the cap has to be completed. */
export const GH_FILES_PER_PR = 100
/** Without an explicit limit `gh pr list` answers with 30, so the 31st open PR would be invisible. */
export const PULL_LIST_LIMIT = 300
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

/** The first fork-line ref that resolves, so a stale `origin/main` cannot silently stand in for `main`. */
export function forkLineRef(runGit) {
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

/**
 * The whole local patch series, as `{ ref, patches }`.
 *
 * Why an empty series throws: `main` always carries `local(...)` commits, so zero of them means the
 * ref or the format is wrong, and a ruler that measures nothing must not report a clean intersection.
 */
export function readLocalPatches({ root = ROOT, line = null, runGit = gitRunner(root) } = {}) {
  const ref = line ?? forkLineRef(runGit)
  if (ref === null) {
    throw new Error(`no fork line ref resolves (${FORK_LINE_REFS.join(', ')})`)
  }
  const logText = runGit([
    'log',
    ref,
    '--grep',
    `^${LOCAL_PATCH_PREFIX}`,
    '--no-renames',
    '--name-only',
    `--format=${RECORD}%H${FIELD}%s`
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
  return { ref, patches }
}

function pullFiles(pull) {
  return [...new Set((pull.files ?? []).map((file) => file?.path).filter(Boolean))].sort()
}

/**
 * A pull request's changed paths, tolerant of both shapes it arrives in: GitHub's `{ path }` entries and
 * the strings `readOpenPulls` normalises them to. Why tolerant rather than strict: a mismatch here
 * intersects nothing, and an empty intersection is this check's pass — a silent green of exactly the kind
 * it exists to prevent.
 */
function changedPaths(pull) {
  return [
    ...new Set(
      (pull.files ?? [])
        .map((entry) => (typeof entry === 'string' ? entry : entry?.path))
        .filter(Boolean)
    )
  ].sort()
}

/**
 * The OPEN pull requests on this repository, each with every file it changes.
 *
 * Every unreadable answer throws rather than being skipped: a PR that cannot be read is a PR whose
 * overlap is unknown, and dropping it would report the obstacle as a clean result.
 */
export function readOpenPulls({ root = ROOT, repo = REPO, runGh = ghRunner(root) } = {}) {
  const raw = runGh([
    'pr',
    'list',
    '--repo',
    repo,
    '--state',
    'open',
    '--limit',
    String(PULL_LIST_LIMIT),
    '--json',
    'number,headRefName,headRefOid,files'
  ])
  const pulls = JSON.parse(raw)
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
  return pulls.map((pull) => {
    const number = Number(pull.number)
    if (!Number.isInteger(number) || number <= 0) {
      throw new Error(`gh pr list answered a pull request with no number: ${JSON.stringify(pull)}`)
    }
    const files = pullFiles(pull)
    if (files.length < GH_FILES_PER_PR) {
      return {
        number,
        headRefName: pull.headRefName ?? '',
        headRefOid: pull.headRefOid ?? '',
        files
      }
    }
    const diffFiles = runGh(['pr', 'diff', String(number), '--repo', repo, '--name-only'])
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
    if (diffFiles.length < files.length) {
      throw new Error(
        `PR #${number} listed ${files.length} files and gh pr diff answered ${diffFiles.length}, so its file list is incomplete`
      )
    }
    return {
      number,
      headRefName: pull.headRefName ?? '',
      headRefOid: pull.headRefOid ?? '',
      files: [...new Set(diffFiles)].sort()
    }
  })
}

const UNKNOWN_CONTAINMENT = () => null

/**
 * The intersection, as findings an operator can act on: one per (pull request, file), naming the patch
 * or patches that own the file.
 *
 * `contains(patchSha, headOid)` answers whether the branch's base already carries that patch — `true`,
 * `false`, or `null` when the clone cannot say. It is context, never a filter: the rule is about who
 * owns the file, and a branch that predates a patch and one that already carries it still disagree with
 * the fork the moment the branch edits it.
 */
export function judgeOverlap({ patches = [], pulls = [], contains = UNKNOWN_CONTAINMENT } = {}) {
  const owners = new Map()
  for (const patch of patches) {
    for (const file of patch.files) {
      const list = owners.get(file) ?? []
      list.push(patch)
      owners.set(file, list)
    }
  }
  const findings = []
  for (const pull of [...pulls].sort((left, right) => left.number - right.number)) {
    const files = changedPaths(pull).filter((file) => owners.has(file))
    if (files.length === 0) {
      continue
    }
    findings.push({
      number: pull.number,
      headRefName: pull.headRefName ?? '',
      files: files.map((file) => ({
        file,
        patches: owners.get(file).map((patch) => ({
          sha: patch.sha,
          subject: patch.subject,
          area: patch.area,
          inBranch: contains(patch.sha, pull.headRefOid)
        }))
      }))
    })
  }
  return {
    patches: patches.length,
    patchFiles: owners.size,
    pulls: pulls.length,
    fileCount: findings.reduce((total, finding) => total + finding.files.length, 0),
    findings
  }
}

const CONTAINMENT = {
  true: 'the branch already carries that patch, so only its own edits can disagree with it',
  false: 'the branch does not carry that patch, so the two sides disagree about this file today',
  null: "the branch's head is not in this clone, so whether it carries that patch is unknown"
}

/** How many files one PR may list before the rest are counted rather than printed. */
const FILES_PER_PULL = 10
const PATCHES_PER_FILE = 3

export function describeVerdict(verdict) {
  const scope =
    `${verdict.patches} local patch(es) touch ${verdict.patchFiles} file(s); ` +
    `${verdict.pulls} open PR(s) were read`
  if (verdict.findings.length === 0) {
    return `local patch ownership: pass — ${scope}, and none of them changes those files.`
  }
  const lines = [`local patch ownership: ${verdict.fileCount} file(s) an open PR branch changes`]
  for (const finding of verdict.findings) {
    const branch = finding.headRefName ? ` (${finding.headRefName})` : ''
    lines.push(
      '',
      `PR #${finding.number}${branch} changes ${finding.files.length} file(s) a local patch also touches:`
    )
    for (const entry of finding.files.slice(0, FILES_PER_PULL)) {
      lines.push(`  ${entry.file}`)
      for (const patch of entry.patches.slice(0, PATCHES_PER_FILE)) {
        lines.push(`    patch ${patch.sha.slice(0, 11)} ${patch.subject}`)
        lines.push(`      ${CONTAINMENT[String(patch.inBranch)]}`)
      }
      if (entry.patches.length > PATCHES_PER_FILE) {
        lines.push(`    …and ${entry.patches.length - PATCHES_PER_FILE} more patch(es)`)
      }
    }
    if (finding.files.length > FILES_PER_PULL) {
      lines.push(`  …and ${finding.files.length - FILES_PER_PULL} more file(s)`)
    }
  }
  lines.push(
    '',
    'LOCAL-PATCHES.md § Rules: a local patch may only touch files that no PR branch owns. Land the PR',
    'first, or move the fork hunks into a fork-owned module, so the fork and the branch cannot carry',
    'two versions of one file.'
  )
  return lines.join('\n')
}

function commitPresent(runGit, revision) {
  try {
    runGit(['cat-file', '-e', `${revision}^{commit}`])
    return true
  } catch {
    return false
  }
}

/**
 * Whether a pull request's head already contains a patch commit.
 *
 * Why `null` and not a fetch: this runs from an operator's checkout, and a check that fetched every PR
 * head would write refs on every run for one line of context. The head simply being absent is reported
 * as unknown, which is what it is.
 */
export function containmentProbe({ root = ROOT, runGit = gitRunner(root) } = {}) {
  const heads = new Map()
  return (patchSha, headOid) => {
    if (!headOid) {
      return null
    }
    if (!heads.has(headOid)) {
      heads.set(headOid, commitPresent(runGit, headOid))
    }
    if (heads.get(headOid) === false) {
      return null
    }
    try {
      runGit(['merge-base', '--is-ancestor', patchSha, headOid])
      return true
    } catch (error) {
      // `merge-base --is-ancestor` exits 1 for "no"; anything else means the question was not answered.
      return error?.status === 1 ? false : null
    }
  }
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
  const log = deps.log ?? ((line) => console.log(line))
  const error = deps.error ?? ((line) => console.error(line))
  let verdict
  try {
    const { ref, patches } = readLocalPatches({ root, line: options.line, runGit })
    const pulls = readOpenPulls({ root, repo, runGh: deps.runGh ?? ghRunner(root) })
    verdict = {
      line: ref,
      ...judgeOverlap({
        patches,
        pulls,
        contains: deps.contains ?? containmentProbe({ root, runGit })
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
  // Why: an uncaught throw exits 1, the same code as "an overlap was found", so a crash must report 2
  // (cannot tell) instead of masquerading as a finding.
  try {
    process.exit(main())
  } catch (error) {
    console.error(`local patch ownership: cannot tell — ${firstLine(error)}`)
    process.exit(2)
  }
}

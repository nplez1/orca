#!/usr/bin/env node
/**
 * Fast-forward this checkout's `main` to the fork's, and refuse — loudly — every state where that is
 * not a fast-forward.
 *
 * Why a script and not `git pull` on a ticker: `pull` merges by default, and a merge commit on `main`
 * turns every fork branch cut from it into a rebase. The single write this program can make is
 * `git merge --ff-only <sha>`; `assertSafeGitArgs` admits only that shape plus six read commands, so
 * no flag or option string can reach reset, force, push or a checkout. The fetch is an explicit
 * non-force refspec into `refs/remotes/<remote>/<branch>`, which cannot move a local branch.
 *
 * `--dry-run` writes nothing at all: it does not fetch, it reads the fork with `ls-remote` and
 * compares against the object it already has. A fork commit this clone has never fetched cannot be
 * counted, and that is reported as "cannot tell" rather than as "up to date".
 *
 *   node local/sync-main.mjs                  fetch, then fast-forward main if that is all it is
 *   node local/sync-main.mjs --dry-run        decide and print, write nothing
 *   node local/sync-main.mjs --no-fetch       judge the refs already fetched
 *   node local/sync-main.mjs --remote upstream
 *
 * Exit: 0 current or fast-forwarded (also for a `--dry-run` that would not refuse); 1 refused, with
 * the reason printed; 2 cannot tell, which is never a pass.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'

export const DEFAULT_REMOTE = 'origin'
export const DEFAULT_BRANCH = 'main'

/** The merge shape this program is allowed to run: a fast-forward onto one commit, nothing else. */
export const FORWARD_ARGS = ['merge', '--ff-only']

/**
 * Every git command this program may invoke. An allowlist rather than a denylist because the denylist
 * version admitted `update-ref`, `branch -D`, `restore` and `+refspec`, and the header's safety claim
 * has to be true of the code as written.
 */
export const ALLOWED_COMMANDS = new Set([
  'rev-parse',
  'status',
  'worktree',
  'rev-list',
  'ls-remote',
  'fetch',
  'merge'
])

/** `rev-parse` may be asked these and nothing else; every other argument is a ref, path or revision. */
const REV_PARSE_FLAGS = new Set([
  '--is-inside-work-tree',
  '--show-toplevel',
  '--abbrev-ref',
  '--git-path',
  '--verify',
  '--quiet'
])
/** A revision, ref or path this program asks about: never a flag, never whitespace. */
const TOKEN = /^[A-Za-z0-9._/@^{}~][A-Za-z0-9._/@^{}~-]*$/
const SHA = /^[0-9a-f]{7,40}$/
const REMOTE_NAME = /^[A-Za-z0-9._][A-Za-z0-9._/-]*$/
const BRANCH_REF = /^refs\/heads\/[A-Za-z0-9._][A-Za-z0-9._/-]*$/
const FETCH_REFSPEC = /^refs\/heads\/[A-Za-z0-9._/-]+:refs\/remotes\/[A-Za-z0-9._/-]+$/
/** The only range this program asks `rev-list` about. */
const COUNT_RANGE = /^[0-9a-f]{7,40}\.\.\.[A-Za-z0-9._/@-]+$/

const same = (args, expected) =>
  args.length === expected.length && expected.every((value, index) => args[index] === value)

/**
 * The exact shapes this program runs, one entry per command. An allowlist of *shapes* and not of
 * command names: a name-only guard still admitted `worktree add`, `fetch --prune`,
 * `fetch --upload-pack=…`, `fetch origin x:refs/heads/y` and `merge --ff-only --abort`, so the header's
 * claim about a fast-forward-only write was not true of the code.
 */
const SHAPES = {
  'rev-parse': (rest) =>
    rest.length >= 1 &&
    rest.length <= 3 &&
    rest.every((arg) => REV_PARSE_FLAGS.has(arg) || TOKEN.test(arg)),
  status: (rest) => same(rest, ['--porcelain']),
  worktree: (rest) => same(rest, ['list', '--porcelain']),
  'rev-list': (rest) =>
    rest.length === 3 &&
    same(rest.slice(0, 2), ['--left-right', '--count']) &&
    COUNT_RANGE.test(rest[2]),
  'ls-remote': (rest) =>
    rest.length === 3 &&
    rest[0] === '--heads' &&
    REMOTE_NAME.test(rest[1]) &&
    BRANCH_REF.test(rest[2]),
  // The one fetch: a non-force refspec into a remote-tracking ref, and `--refmap=` so the remote's own
  // refspec cannot apply as well — a mirror refspec there can move a local branch no worktree holds.
  fetch: (rest) =>
    rest.length === 5 &&
    same(rest.slice(0, 3), ['--no-tags', '--no-prune', '--refmap=']) &&
    REMOTE_NAME.test(rest[3]) &&
    FETCH_REFSPEC.test(rest[4]),
  merge: (rest) => rest.length === 2 && rest[0] === '--ff-only' && SHA.test(rest[1])
}

/** A git dir entry that means another operation owns this tree. */
const IN_PROGRESS = [
  ['merge', 'MERGE_HEAD'],
  ['rebase', 'rebase-merge'],
  ['rebase', 'rebase-apply'],
  ['cherry-pick', 'CHERRY_PICK_HEAD'],
  ['revert', 'REVERT_HEAD'],
  ['sequencer', 'sequencer'],
  ['bisect', 'BISECT_LOG']
]

const NAME_PATTERN = /^[A-Za-z0-9._][A-Za-z0-9._/-]*$/

export function usage() {
  return `usage: node local/sync-main.mjs [--dry-run] [--no-fetch] [--remote <name>] [--branch <name>] [--json]

  --dry-run         decide and print the decision; fetch and write nothing
  --no-fetch        judge the remote-tracking refs as they already are
  --remote <name>   the remote to fast-forward from (default: ${DEFAULT_REMOTE})
  --branch <name>   the branch to fast-forward      (default: ${DEFAULT_BRANCH})
  --json            print the decision as JSON
`
}

export function parseArgs(argv) {
  const options = {
    dryRun: false,
    fetch: true,
    remote: DEFAULT_REMOTE,
    branch: DEFAULT_BRANCH,
    json: false,
    help: false
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = String(argv[index])
    if (arg === '--dry-run') {
      options.dryRun = true
    } else if (arg === '--no-fetch') {
      options.fetch = false
    } else if (arg === '--json') {
      options.json = true
    } else if (arg === '--help' || arg === '-h') {
      options.help = true
    } else if (arg.startsWith('--')) {
      const equals = arg.indexOf('=')
      const name = equals === -1 ? arg.slice(2) : arg.slice(2, equals)
      if (name !== 'remote' && name !== 'branch') {
        throw new Error(`unknown argument: ${arg}\n${usage()}`)
      }
      // Why from the first `=`: a value may contain one, and splitting on every `=` truncates it.
      const value = equals === -1 ? argv[index + 1] : arg.slice(equals + 1)
      if (value === undefined || String(value).startsWith('-')) {
        throw new Error(`--${name} needs a value\n${usage()}`)
      }
      options[name] = String(value)
      if (equals === -1) {
        index += 1
      }
    } else {
      throw new Error(`unknown argument: ${arg}\n${usage()}`)
    }
  }
  return options
}

/** A remote or branch that could be read as an option is refused before it reaches git. */
export function assertName(value, what) {
  if (!NAME_PATTERN.test(String(value))) {
    throw new Error(`refusing ${what} "${String(value)}": it is not a plain ref name`)
  }
  return String(value)
}

/**
 * Why every git call goes through here: the shapes table is the only place a write could be added, and
 * a call that is not one of those shapes is refused before git runs.
 */
export function assertSafeGitArgs(args) {
  const argv = Array.isArray(args) ? args.map(String) : []
  const [command, ...rest] = argv
  const shape = SHAPES[command]
  if (!shape) {
    throw new Error(
      `refusing to run \`git ${argv.join(' ')}\`: ${String(command)} is not a shape this program reads`
    )
  }
  if (!shape(rest)) {
    throw new Error(
      `refusing to run \`git ${argv.join(' ')}\`: not one of the shapes this program runs`
    )
  }
  return argv
}

/**
 * `XY path` per line; `??` is untracked, everything else is a change to a tracked path. The path is
 * taken verbatim from column 3 — trimming the line first shifts ` M path` into `M  ath`, which named
 * the wrong file in the refusal that exists to name the right one.
 */
export function parseStatus(porcelain) {
  const tracked = []
  const untracked = []
  for (const line of String(porcelain ?? '').split('\n')) {
    if (line.trim() === '') {
      continue
    }
    const entry = line.slice(3).replace(/\s+$/, '')
    if (line.startsWith('??')) {
      untracked.push(entry)
    } else {
      tracked.push(entry)
    }
  }
  return { tracked, untracked }
}

/**
 * The decision, and every reason to refuse it. Pure: the caller reads git, this judges.
 *
 * `ahead` counts commits on local `branch` the remote lacks, `behind` the reverse. Untracked files do
 * not refuse — `merge --ff-only` aborts rather than overwrite one, so a stray log file cannot stop the
 * ticker and cannot lose work either.
 */
export function judgeSync({
  branch = DEFAULT_BRANCH,
  remote = DEFAULT_REMOTE,
  currentBranch = null,
  detachedAt = null,
  status = { tracked: [], untracked: [] },
  inProgress = [],
  worktreeOfBranch = null,
  ahead = 0,
  behind = 0,
  remoteRefKnown = true
}) {
  const reasons = []
  if (currentBranch === null) {
    reasons.push({
      code: 'detached-head',
      message: `HEAD is detached at ${detachedAt ?? 'an unknown commit'}, so there is no ${branch} to fast-forward`
    })
  } else if (currentBranch !== branch) {
    reasons.push({
      code: 'branch-mismatch',
      message: `HEAD is on "${String(currentBranch)}", not "${branch}"`
    })
  }
  // Why its own code: git cannot move a ref another worktree has checked out, so this is a different
  // refusal from "you are on the wrong branch" — the remedy is to go to that worktree.
  if (worktreeOfBranch) {
    reasons.push({
      code: 'branch-held-elsewhere',
      message: `${branch} is checked out at ${String(worktreeOfBranch)}; a ref git holds there cannot be moved from here`
    })
  }
  for (const operation of inProgress) {
    reasons.push({
      code: 'operation-in-progress',
      message: `a ${operation} is in progress; finishing or aborting it is the owner's call`
    })
  }
  if (status.tracked.length > 0) {
    reasons.push({
      code: 'dirty-tree',
      message: `the working tree has ${status.tracked.length} uncommitted change(s): ${summarise(status.tracked)}`
    })
  }
  if (!remoteRefKnown) {
    reasons.push({
      code: 'no-remote-ref',
      message: `${remote}/${branch} is not on the remote or in this clone, so there is nothing to fast-forward to`
    })
  }
  if (ahead > 0 && behind > 0) {
    reasons.push({
      code: 'diverged',
      message: `${branch} has diverged: ${ahead} commit(s) the fork lacks, ${behind} it has that ${branch} lacks — a merge commit on ${branch} is not the answer`
    })
  } else if (ahead > 0 && remoteRefKnown) {
    reasons.push({
      code: 'ahead-only',
      message: `${branch} is ${ahead} commit(s) ahead of ${remote}/${branch}, so the fork has not accepted them — a fast-forward cannot apply`
    })
  }
  const action = reasons.length > 0 ? 'refuse' : behind > 0 ? 'fast-forward' : 'current'
  return { action, reasons, ahead, behind, untracked: status.untracked, branch, remote }
}

function summarise(entries, limit = 5) {
  const head = entries.slice(0, limit).join(', ')
  return entries.length > limit ? `${head} (+${entries.length - limit} more)` : head
}

/** The git reader both the CLI and the tests inject; `env` isolates a fixture repo from this machine. */
export function gitReader({ root, env = process.env, trim = true }) {
  return (args) => {
    assertSafeGitArgs(args)
    const out = execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 1 << 24,
      env: { ...env, GIT_TERMINAL_PROMPT: '0' }
    })
    return trim ? out.trim() : out
  }
}

function tryRead(read, args) {
  try {
    return read(args)
  } catch {
    return null
  }
}

/** The branch a worktree has checked out, per `git worktree list --porcelain`, or null. */
export function worktreeHolding(porcelain, branch) {
  let current = null
  for (const line of String(porcelain ?? '').split('\n')) {
    if (line.startsWith('worktree ')) {
      current = line.slice('worktree '.length).trim()
    } else if (line === `branch refs/heads/${branch}` && current !== null && current !== '') {
      return current
    }
  }
  return null
}

function inProgressOperations(git, root) {
  const found = []
  for (const [operation, entry] of IN_PROGRESS) {
    const path = tryRead(git, ['rev-parse', '--git-path', entry])
    if (!path) {
      continue
    }
    const absolute = isAbsolute(path) ? path : resolve(root, path)
    if (existsSync(absolute)) {
      found.push(operation)
    }
  }
  return found
}

/** `git ls-remote` prints `<sha>\t<ref>`; the fork's head for `branch`, or null when it is absent. */
export function advertisedHead(listing, branch) {
  for (const line of String(listing ?? '').split('\n')) {
    const [sha, ref] = line.trim().split(/\s+/)
    if (ref === `refs/heads/${branch}` && sha) {
      return sha
    }
  }
  return null
}

/** Two integers or null: a `rev-list --count` that half-answered is not a comparison. */
export function parseCounts(text) {
  const parts = String(text ?? '')
    .trim()
    .split(/\s+/)
  if (parts.length !== 2 || !parts.every((part) => /^\d+$/.test(part))) {
    return null
  }
  return { behind: Number(parts[0]), ahead: Number(parts[1]) }
}

const cannot = (reasons) => ({ action: 'cannot-tell', reasons })

/**
 * Gather, judge, and — only for a fast-forward on a clean tree, re-checked immediately before the
 * merge — land on the exact fork head. Everything else returns its reasons untouched.
 */
export function syncMain({ root = process.cwd(), env = process.env, options = {} } = {}) {
  const dryRun = options.dryRun === true
  const remote = assertName(options.remote ?? DEFAULT_REMOTE, 'remote')
  const branch = assertName(options.branch ?? DEFAULT_BRANCH, 'branch')
  const fetch = (options.fetch ?? true) && !dryRun
  const git = gitReader({ root, env })
  const raw = gitReader({ root, env, trim: false })

  if (tryRead(git, ['rev-parse', '--is-inside-work-tree']) !== 'true') {
    return {
      ...cannot([{ code: 'not-a-work-tree', message: `${root} is not a git work tree` }]),
      root
    }
  }
  // Why the top level: `root` may be a subdirectory or a symlinked spelling of the worktree, and
  // comparing that against git's own path made this worktree look like a second one holding the branch.
  const toplevel = tryRead(git, ['rev-parse', '--show-toplevel']) ?? root
  const headFull = tryRead(git, ['rev-parse', 'HEAD'])
  const name = tryRead(git, ['rev-parse', '--abbrev-ref', 'HEAD'])
  const porcelain = tryRead(raw, ['status', '--porcelain'])
  if (porcelain === null) {
    return {
      ...cannot([
        {
          code: 'status-unreadable',
          message: `\`git status\` failed in ${root}, so the tree is unknown`
        }
      ]),
      root
    }
  }
  const status = parseStatus(porcelain)
  const base = {
    root,
    branch,
    remote,
    dryRun,
    fetch,
    head: headFull ? headFull.slice(0, 7) : null,
    headFull,
    untracked: status.untracked
  }
  const tracking = `refs/remotes/${remote}/${branch}`
  let remoteHead = null
  let compared = null
  if (fetch) {
    try {
      git([
        'fetch',
        '--no-tags',
        '--no-prune',
        '--refmap=',
        remote,
        `refs/heads/${branch}:${tracking}`
      ])
    } catch (error) {
      // Why ask again on failure: git reports a missing ref and an unreachable remote the same way,
      // and "the fork has no such branch" is a refusal while "the network broke" is a cannot-tell.
      const advertised = tryRead(git, ['ls-remote', '--heads', remote, `refs/heads/${branch}`])
      if (advertised !== null && advertisedHead(advertised, branch) === null) {
        return {
          ...base,
          ...judgeSync({
            branch,
            remote,
            currentBranch: name === 'HEAD' ? null : name,
            remoteRefKnown: false
          }),
          remoteHead: null,
          comparedWith: null
        }
      }
      return {
        ...base,
        ...cannot([
          {
            code: 'fetch-failed',
            message: `could not fetch ${remote}/${branch}: ${firstStderr(error)}`
          }
        ])
      }
    }
    remoteHead = tryRead(git, ['rev-parse', '--verify', '--quiet', tracking])
    compared = remoteHead
  } else {
    const listing = tryRead(git, ['ls-remote', '--heads', remote, `refs/heads/${branch}`])
    if (listing === null) {
      return {
        ...base,
        ...cannot([
          {
            code: 'ls-remote-failed',
            message: `could not read ${remote}/${branch} from the remote`
          }
        ])
      }
    }
    remoteHead = advertisedHead(listing, branch)
    const tracked = tryRead(git, ['rev-parse', '--verify', '--quiet', tracking])
    if (remoteHead && remoteHead === tracked) {
      compared = tracked
    } else if (
      remoteHead &&
      tryRead(git, ['rev-parse', '--verify', '--quiet', `${remoteHead}^{commit}`])
    ) {
      compared = remoteHead
    } else if (remoteHead) {
      return {
        ...base,
        remoteHead,
        ...cannot([
          {
            code: 'remote-commit-absent',
            message: `the fork's ${branch} is at ${remoteHead.slice(0, 7)} and this clone has never fetched it, so ahead/behind cannot be counted — run without --dry-run (or fetch) to compare`
          }
        ])
      }
    }
  }
  const state = {
    branch,
    remote,
    currentBranch: name === 'HEAD' ? null : name,
    detachedAt: name === 'HEAD' && headFull ? headFull.slice(0, 7) : null,
    status,
    inProgress: inProgressOperations(git, root),
    worktreeOfBranch: otherWorktreeHolding(git, toplevel, branch)
  }
  if (!remoteHead) {
    return {
      ...base,
      ...judgeSync({ ...state, remoteRefKnown: false }),
      remoteHead,
      comparedWith: compared
    }
  }
  const counts = compared
    ? parseCounts(tryRead(git, ['rev-list', '--left-right', '--count', `${compared}...HEAD`]))
    : null
  if (counts === null) {
    return {
      ...base,
      ...cannot([
        {
          code: 'cannot-compare',
          message: `${String(compared).slice(0, 7)} and HEAD could not be compared, so the distance is unknown`
        }
      ]),
      remoteHead,
      comparedWith: compared
    }
  }
  const final = {
    ...base,
    ...judgeSync({ ...state, ahead: counts.ahead, behind: counts.behind, remoteRefKnown: true }),
    remoteHead,
    comparedWith: compared
  }
  if (final.action !== 'fast-forward' || dryRun) {
    return final
  }
  // Why re-read: the fetch and the checks above take time, and a commit or a checkout in that window
  // would make the merge land on something other than the state that was judged.
  const statusNow = tryRead(raw, ['status', '--porcelain'])
  const movedNow =
    statusNow === null ||
    tryRead(git, ['rev-parse', '--abbrev-ref', 'HEAD']) !== branch ||
    tryRead(git, ['rev-parse', 'HEAD']) !== headFull ||
    parseStatus(statusNow).tracked.length > 0
  if (movedNow) {
    return {
      ...final,
      ...cannot([
        {
          code: 'tree-moved',
          message: 'HEAD, the branch or the tree changed while the decision was being made'
        }
      ])
    }
  }
  try {
    // Why the commit and not `origin/main`: a tag or a local branch spelled the same shadows the
    // remote-tracking name, and merging that name would land on the wrong revision.
    git([...FORWARD_ARGS, compared])
  } catch (error) {
    return {
      ...final,
      ...cannot([
        {
          code: 'fast-forward-failed',
          message: `git ${FORWARD_ARGS.join(' ')} ${String(compared).slice(0, 7)} failed: ${firstStderr(error)}`
        }
      ])
    }
  }
  const landed = tryRead(git, ['rev-parse', 'HEAD'])
  if (landed !== remoteHead) {
    return {
      ...final,
      ...cannot([
        {
          code: 'unexpected-head',
          message: `the fast-forward landed on ${String(landed).slice(0, 10)} and the fork head is ${remoteHead.slice(0, 10)}`
        }
      ])
    }
  }
  return { ...final, action: 'fast-forwarded', newHead: landed }
}

/**
 * Why realpath both sides: git reports the worktree's resolved path, while the caller's `root` may
 * carry a symlinked prefix (`/tmp` on macOS is `/private/tmp`), and comparing the two spellings made
 * this worktree look like a second one holding the branch — a refusal that blocked every sync under a
 * symlinked path.
 */
function realpathOr(path) {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}

function otherWorktreeHolding(git, root, branch) {
  const listing = tryRead(git, ['worktree', 'list', '--porcelain'])
  if (!listing) {
    return null
  }
  const holding = worktreeHolding(listing, branch)
  return holding && realpathOr(holding) !== realpathOr(root) ? holding : null
}

function firstStderr(error) {
  const stderr = String(error?.stderr ?? error?.message ?? '')
  return (
    stderr
      .split('\n')
      .findLast((line) => line.trim() !== '')
      ?.trim() ?? 'unknown error'
  )
}

export function formatReport(report) {
  const lines = []
  if (report.action === 'cannot-tell') {
    // Why not "nothing changed": a failed attempt may have moved HEAD, and the reasons say which.
    lines.push('sync-main: cannot tell — see the reasons below')
  } else if (report.action === 'refuse') {
    lines.push(`sync-main: refused — ${report.reasons.length} reason(s), nothing changed`)
  } else if (report.action === 'fast-forwarded') {
    lines.push(
      `sync-main: fast-forwarded ${report.branch} ${String(report.head)} -> ${String(report.newHead).slice(0, 7)} (${report.behind} commit(s) from ${report.remote}/${report.branch})`
    )
  } else if (report.action === 'fast-forward') {
    lines.push(
      `sync-main: would fast-forward ${report.branch} ${String(report.head)} -> ${String(report.remoteHead).slice(0, 7)} (${report.behind} commit(s)); --dry-run, nothing written`
    )
  } else {
    lines.push(`sync-main: up to date — ${report.branch} is ${report.remote}/${report.branch}`)
  }
  for (const reason of report.reasons ?? []) {
    lines.push(`  ${reason.code}: ${reason.message}`)
  }
  if (report.untracked?.length > 0) {
    lines.push(
      `  note: ${report.untracked.length} untracked path(s) left alone (a fast-forward aborts rather than overwrite them): ${summarise(report.untracked)}`
    )
  }
  return lines.join('\n')
}

export function exitCodeFor(report) {
  if (report.action === 'cannot-tell') {
    return 2
  }
  return report.action === 'refuse' ? 1 : 0
}

function main() {
  let options
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error(error.message)
    process.exit(2)
  }
  if (options.help) {
    process.stdout.write(usage())
    process.exit(0)
  }
  let report
  try {
    report = syncMain({ options })
  } catch (error) {
    console.error(`sync-main: cannot tell — ${firstStderr(error)}`)
    process.exit(2)
  }
  console.log(options.json ? JSON.stringify(report, null, 2) : formatReport(report))
  process.exit(exitCodeFor(report))
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main()
}

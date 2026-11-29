#!/usr/bin/env node
/**
 * Fast-forward this checkout's `main` to the fork's, and refuse — loudly — every state where that is
 * not a fast-forward.
 *
 * Why a script and not `git pull` on a ticker: `pull` merges by default, and a merge commit on `main`
 * turns every fork branch cut from it into a rebase. The single write here is `git merge --ff-only`,
 * which either lands exactly on the remote head or leaves the tree untouched. `reset`, `--hard`,
 * `--force`, `checkout` and `push` are refused by `assertSafeGitArgs` before any command runs, so no
 * flag combination can reach them.
 *
 * Refusals are printed with their cause and nothing is changed: a dirty tree, a divergent `main`, a
 * `main` that is ahead of the fork, a detached HEAD, a `main` checked out in another worktree, an
 * operation already in progress (merge, rebase, cherry-pick, revert), or a missing remote ref.
 *
 *   node local/sync-main.mjs                  fetch, then fast-forward main if that is all it is
 *   node local/sync-main.mjs --dry-run        decide and print, change nothing
 *   node local/sync-main.mjs --no-fetch       judge the refs already fetched
 *   node local/sync-main.mjs --remote upstream
 *
 * Exit: 0 current or fast-forwarded (also for a `--dry-run` that would not refuse); 1 refused, with
 * the reason printed; 2 cannot tell, which is never a pass.
 */
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'

export const DEFAULT_REMOTE = 'origin'
export const DEFAULT_BRANCH = 'main'

/** The only write this program performs: land on the remote head, or change nothing. */
export const FORWARD_ARGS = ['merge', '--ff-only']

/** Refused before they are run, so the safety claim above cannot be edited away by accident. */
export const FORBIDDEN_GIT_ARGS = [
  'reset',
  'checkout',
  'switch',
  'push',
  'pull',
  'rebase',
  'commit',
  'clean',
  'stash',
  '--hard',
  '--force',
  '-f'
]

/** A git dir entry that means another operation owns this tree. */
const IN_PROGRESS = [
  ['merge', 'MERGE_HEAD'],
  ['rebase', 'rebase-merge'],
  ['rebase', 'rebase-apply'],
  ['cherry-pick', 'CHERRY_PICK_HEAD'],
  ['revert', 'REVERT_HEAD'],
  ['bisect', 'BISECT_LOG']
]

export function usage() {
  return `usage: node local/sync-main.mjs [--dry-run] [--no-fetch] [--remote <name>] [--branch <name>] [--json]

  --dry-run         decide and print the decision; change nothing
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
    const arg = argv[index]
    if (arg === '--dry-run') {
      options.dryRun = true
    } else if (arg === '--no-fetch') {
      options.fetch = false
    } else if (arg === '--json') {
      options.json = true
    } else if (arg === '--help' || arg === '-h') {
      options.help = true
    } else if (arg === '--remote' || arg === '--branch') {
      const value = argv[index + 1]
      if (!value || value.startsWith('--')) {
        throw new Error(`${arg} needs a value\n${usage()}`)
      }
      options[arg === '--remote' ? 'remote' : 'branch'] = value
      index += 1
    } else if (arg.startsWith('--remote=') || arg.startsWith('--branch=')) {
      const [name, value] = arg.slice(2).split('=')
      if (!value) {
        throw new Error(`${arg} needs a value\n${usage()}`)
      }
      options[name] = value
    } else {
      throw new Error(`unknown argument: ${arg}\n${usage()}`)
    }
  }
  return options
}

/**
 * Why every git call goes through here: one place that refuses the destructive verbs, so a later edit
 * cannot add one by calling `execFileSync` directly without tripping the test that pins the list.
 */
export function assertSafeGitArgs(args) {
  for (const arg of args) {
    if (FORBIDDEN_GIT_ARGS.includes(arg)) {
      throw new Error(`refusing to run \`git ${args.join(' ')}\`: ${arg} is not a fast-forward`)
    }
  }
  return args
}

/** `XY path` per line; `??` is untracked, everything else is a change to a tracked path. */
export function parseStatus(porcelain) {
  const tracked = []
  const untracked = []
  for (const line of String(porcelain ?? '').split('\n')) {
    if (line.trim() === '') {
      continue
    }
    const entry = line.slice(3).trim() || line.trim()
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
    const where = worktreeOfBranch
      ? `, and ${branch} is checked out at ${String(worktreeOfBranch)}`
      : ''
    reasons.push({
      code: 'branch-mismatch',
      message: `HEAD is on "${String(currentBranch)}", not "${branch}"${where}`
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
      message: `${remote}/${branch} is unknown here, so there is nothing to fast-forward to (--no-fetch skips the fetch)`
    })
  }
  if (ahead > 0 && behind > 0) {
    reasons.push({
      code: 'diverged',
      message: `${branch} has diverged: ${ahead} commit(s) the fork lacks, ${behind} it has that ${branch} lacks — this needs a human, and a merge commit on ${branch} is not it`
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
export function gitReader({ root, env = process.env }) {
  return (args) => {
    assertSafeGitArgs(args)
    return execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 1 << 24,
      env: { ...env, GIT_TERMINAL_PROMPT: '0' }
    }).trim()
  }
}

function tryGit(git, args) {
  try {
    return git(args)
  } catch {
    return null
  }
}

/** The branch a worktree other than `root` has checked out, or null. */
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

/** Refuse when another worktree holds `branch`: git cannot move a ref that is checked out elsewhere. */
function otherWorktreeHolding(git, root, branch) {
  const listing = tryGit(git, ['worktree', 'list', '--porcelain'])
  if (!listing) {
    return null
  }
  const holding = worktreeHolding(listing, branch)
  return holding && resolve(holding) !== resolve(root) ? holding : null
}

function inProgressOperations(git, root) {
  const found = []
  for (const [operation, entry] of IN_PROGRESS) {
    const path = tryGit(git, ['rev-parse', '--git-path', entry])
    if (!path) {
      continue
    }
    const absolute = isAbsolute(path) ? path : resolve(root, path)
    if (existsSync(absolute) && !found.includes(operation)) {
      found.push(operation)
    }
  }
  return found
}

/**
 * Gather, judge, and — only for a fast-forward on a clean tree — land on the remote head and check
 * that HEAD is that exact commit. Everything else returns its reasons untouched.
 */
export function syncMain({ root = process.cwd(), env = process.env, options = {} } = {}) {
  const { dryRun = false, fetch = true, remote = DEFAULT_REMOTE, branch = DEFAULT_BRANCH } = options
  const git = gitReader({ root, env })
  if (tryGit(git, ['rev-parse', '--is-inside-work-tree']) !== 'true') {
    return {
      action: 'cannot-tell',
      reasons: [{ code: 'not-a-work-tree', message: `${root} is not a git work tree` }],
      root
    }
  }
  if (fetch) {
    try {
      git(['fetch', '--no-tags', remote])
    } catch (error) {
      const first = String(error.stderr ?? error.message ?? '')
        .split('\n')[0]
        .trim()
      return {
        action: 'cannot-tell',
        reasons: [{ code: 'fetch-failed', message: `could not fetch ${remote}: ${first}` }],
        root
      }
    }
  }
  const name = tryGit(git, ['rev-parse', '--abbrev-ref', 'HEAD'])
  const detachedAt = name === 'HEAD' ? tryGit(git, ['rev-parse', '--short', 'HEAD']) : null
  const currentBranch = name === 'HEAD' ? null : name
  const status = parseStatus(tryGit(git, ['status', '--porcelain']) ?? '')
  const remoteRef = `refs/remotes/${remote}/${branch}`
  const remoteHead = tryGit(git, ['rev-parse', '--verify', '--quiet', remoteRef])
  let ahead = 0
  let behind = 0
  if (remoteHead) {
    // `--left-right --count A...B` prints "<only in A> <only in B>": behind, then ahead.
    const counts = (
      tryGit(git, ['rev-list', '--left-right', '--count', `${remote}/${branch}...HEAD`]) ?? ''
    ).split(/\s+/)
    behind = Number(counts[0]) || 0
    ahead = Number(counts[1]) || 0
  }
  const decision = judgeSync({
    branch,
    remote,
    currentBranch,
    detachedAt,
    status,
    inProgress: inProgressOperations(git, root),
    worktreeOfBranch: otherWorktreeHolding(git, root, branch),
    ahead,
    behind,
    remoteRefKnown: Boolean(remoteHead)
  })
  const head = tryGit(git, ['rev-parse', '--short', 'HEAD'])
  const report = { ...decision, root, head, remoteHead, dryRun, fetch }
  if (decision.action !== 'fast-forward' || dryRun) {
    return report
  }
  try {
    git([...FORWARD_ARGS, `${remote}/${branch}`])
  } catch (error) {
    const stderr = String(error.stderr ?? error.message ?? '')
    const first =
      stderr
        .split('\n')
        .findLast((line) => line.trim() !== '')
        ?.trim() ?? ''
    return {
      ...report,
      action: 'cannot-tell',
      reasons: [
        {
          code: 'fast-forward-failed',
          message: `git ${FORWARD_ARGS.join(' ')} ${remote}/${branch} failed: ${first}`
        }
      ]
    }
  }
  const landedOn = git(['rev-parse', 'HEAD'])
  if (landedOn !== remoteHead) {
    return {
      ...report,
      action: 'cannot-tell',
      reasons: [
        {
          code: 'unexpected-head',
          message: `the fast-forward landed on ${landedOn.slice(0, 10)} and ${remote}/${branch} is ${remoteHead.slice(0, 10)}`
        }
      ]
    }
  }
  return { ...report, action: 'fast-forwarded', newHead: landedOn }
}

export function formatReport(report) {
  const lines = []
  if (report.action === 'cannot-tell') {
    lines.push('sync-main: cannot tell')
  } else if (report.action === 'refuse') {
    lines.push(`sync-main: refused — ${report.reasons.length} reason(s), nothing changed`)
  } else if (report.action === 'fast-forwarded') {
    lines.push(
      `sync-main: fast-forwarded ${report.branch} ${report.head} -> ${report.newHead.slice(0, 7)} (${report.behind} commit(s) from ${report.remote}/${report.branch})`
    )
  } else if (report.action === 'fast-forward') {
    lines.push(
      `sync-main: would fast-forward ${report.branch} ${report.head} -> ${(report.remoteHead ?? '').slice(0, 7)} (${report.behind} commit(s)); --dry-run, nothing changed`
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
    console.error(`sync-main: cannot tell — ${String(error.message).split('\n')[0]}`)
    process.exit(2)
  }
  console.log(options.json ? JSON.stringify(report, null, 2) : formatReport(report))
  process.exit(exitCodeFor(report))
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main()
}

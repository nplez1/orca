#!/usr/bin/env node
// One merge at a time, and what a rebase onto a moved base does to a verdict.
//
// Why a lock at all: two items can each be ready against the same base, and merging both from one
// decision each races on the branch protection and on `main` itself — the second merge is decided against
// a tree that no longer exists. The lock is a file in the repository's shared git dir, so it serialises
// every worktree and every process, which is what "one dispatcher" needs to mean for merges.
//
// Why the rebase is here rather than the item's own branch work: a clean rebase onto the new base is the
// only case where a verdict survives a moved base. `git range-diff` answers whether the series still says
// the same thing — every patch pair unchanged — and a series that does keeps its review. The gates are
// re-run anyway, against the new base, and bot spec §9 says that re-run does not spend either of the
// item's two gate attempts: the base moving is not the branch's fault.
//
// Why "range-diff is empty" is checked as "carries no difference": for an unchanged series `git
// range-diff` prints one `=` row per patch, so an empty output only happens when the range is empty. The
// property the spec wants is that no row marks a change (`!`, `<`, `>` or an unmatched `-`), and that is
// what is measured here.
//
//   node local/merge-lock.mjs --status
//   node local/merge-lock.mjs --run -- gh api -X PUT repos/nplez1/orca/pulls/42/merge -f merge_method=squash -f sha=<head>
// A hand-run `gh pr merge` is refused unapproved on `main` — and a `BLOCKED` pull request is refused by the
// CLI before it sends anything, so the App's bypass never gets evaluated. `local/merge-if-ready.mjs` submits
// the App's approving review for the head and merges through that API request; this wrapper is for the
// command that follows the decision.
//   node local/merge-lock.mjs --rebase --previous-base origin/main --base origin/main
//
// Exit: 0 for a decision, 1 when the lock is held or the verdict was voided, 2 for a usage problem.

import { execFileSync, spawnSync } from 'node:child_process'
import { linkSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'

export const MERGE_DIR_NAME = 'orca-merge'
/** A holder that has not released in this long is presumed dead; the merge it guarded is over. */
export const LOCK_TTL_MS = 30 * 60 * 1000
/** The rebase-triggered gate re-run spends none of the item's two gate attempts (bot spec §9). */
export const REBASE_RECHECK_ATTEMPTS_CHARGED = 0
const POLL_MS = 250

export function mergeDir(commonDir) {
  return join(commonDir, MERGE_DIR_NAME)
}

export function lockPath(commonDir) {
  return join(mergeDir(commonDir), 'merge.lock')
}

/** A pid that is gone cannot be holding anything, and `kill(pid, 0)` is the only question asked. */
export function holderAlive(
  holder,
  { now = Date.now(), ttlMs = LOCK_TTL_MS, alive = pidAlive } = {}
) {
  if (!holder || typeof holder.pid !== 'number') {
    return false
  }
  if (Number(holder.at) && now - Number(holder.at) > ttlMs) {
    return false
  }
  return alive(holder.pid)
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code === 'EPERM'
  }
}

export function readLock(commonDir) {
  const path = lockPath(commonDir)
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    // Why here and not a stat first: the lock can be released between the two calls, and an ENOENT from
    // the mtime fallback would be a crash on the one path that has to stay calm.
    return null
  }
  try {
    const holder = JSON.parse(text)
    return holder && typeof holder === 'object' ? holder : damagedLock(path)
  } catch {
    return damagedLock(path)
  }
}

function damagedLock(path) {
  let at = 0
  try {
    at = statSync(path).mtimeMs
  } catch {
    // The file went away; no mtime is the same answer as an old one here.
  }
  return { pid: null, at, damaged: true }
}

/**
 * Why `link` and not an exclusive create: `O_EXCL` creates the file empty and fills it afterwards, so a
 * reader in that window sees no pid, judges the holder dead, and deletes a lock somebody just took. `link`
 * publishes a complete file or fails with EEXIST, so there is no moment at which a live lock looks dead.
 * Why a shared helper: the reclaim guard needs exactly the same primitive.
 */
function createExclusive(path, content) {
  const temporary = join(
    dirname(path),
    `.${basename(path)}.${process.pid}.${Date.now().toString(36)}`
  )
  writeFileSync(temporary, content)
  try {
    linkSync(temporary, path)
    return true
  } catch (error) {
    if (error.code === 'EEXIST') {
      return false
    }
    throw error
  } finally {
    rmSync(temporary, { force: true })
  }
}

function createLock(commonDir, holder) {
  return createExclusive(lockPath(commonDir), `${JSON.stringify(holder)}\n`)
}

function reclaimGuardPath(commonDir) {
  return join(mergeDir(commonDir), 'merge.lock.reclaim')
}

/**
 * Reclaim a lock whose holder is gone.
 *
 * Why the reclaim takes its own guarded file: the re-read below used to be the whole defence, and two
 * reclaimers could both pass it — A reads the stale lock, B reads it, B removes it and links a fresh one, A
 * then removes B's fresh lock and links its own. Serialising the reclaim under a `link`ed guard closes that
 * window; a guard left behind by a killed process expires like the lock itself.
 */
export function reclaimIfStale(commonDir, options = {}) {
  const holder = readLock(commonDir)
  if (!holder || holderAlive(holder, options)) {
    return { reclaimed: false, holder }
  }
  const guard = reclaimGuardPath(commonDir)
  if (!createExclusive(guard, `${process.pid} ${Date.now()}`)) {
    expireGuard(guard)
    return { reclaimed: false, holder }
  }
  try {
    const current = readLock(commonDir)
    // Why the null-safe compare: a lock file carrying no `at` compares NaN to NaN, which is "different", so
    // nothing could ever remove it.
    if (!current || current.pid !== holder.pid || (current.at ?? null) !== (holder.at ?? null)) {
      return { reclaimed: false, holder: current }
    }
    rmSync(lockPath(commonDir), { force: true })
    return { reclaimed: true, holder }
  } finally {
    rmSync(guard, { force: true })
  }
}

/** A guard older than this is a reclaimer that died mid-reclaim, not one still working. */
const GUARD_TTL_MS = 60 * 1000

function expireGuard(guard) {
  try {
    if (Date.now() - statSync(guard).mtimeMs > GUARD_TTL_MS) {
      rmSync(guard, { force: true })
    }
  } catch {
    // The guard is gone or unreadable; either way another reclaimer is not waiting on this call.
  }
}

/**
 * Take the merge lock. `ok: false` comes with the holder, because the caller has to say who it is waiting
 * on. `waitMs` blocks in the calling process rather than polling from a tick: this is a command, and a
 * command that returns "busy" to be retried by a scheduler spends a whole turn to learn nothing.
 */
export function acquireLock({
  commonDir,
  revision = null,
  note = null,
  pid = process.pid,
  waitMs = 0,
  pollMs = POLL_MS
} = {}) {
  mkdirSync(mergeDir(commonDir), { recursive: true })
  const deadline = Date.now() + Math.max(0, waitMs)
  let reclaimed = false
  for (;;) {
    const holder = { pid, revision, note, at: Date.now(), host: process.env.HOSTNAME ?? null }
    if (createLock(commonDir, holder)) {
      // Why the created holder as the fallback: the lock can be released between the link and this read, and
      // reporting `ok: true` with a null holder would tell the caller nobody holds what it just took.
      return { ok: true, holder: readLock(commonDir) ?? holder, reclaimed }
    }
    if (reclaimIfStale(commonDir).reclaimed) {
      reclaimed = true
      continue
    }
    if (Date.now() + pollMs > deadline) {
      return { ok: false, holder: readLock(commonDir) }
    }
    sleep(pollMs)
  }
}

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

export function releaseLock({ commonDir, pid = process.pid } = {}) {
  const holder = readLock(commonDir)
  if (!holder) {
    return { released: false, holder: null }
  }
  // Why the pid check: a run that lost its lock to a reclaim must not release the new holder's lock.
  if (holder.pid !== null && holder.pid !== pid) {
    return { released: false, holder }
  }
  rmSync(lockPath(commonDir), { force: true })
  return { released: true, holder }
}

/**
 * One `range-diff` row per patch pair. `=` is the same patch; `!` is a rewritten one; `<`/`>` and a `-`
 * side are dropped or added patches. Anything the pattern does not read is treated as a change, because a
 * format this reader cannot parse is not evidence that nothing changed.
 */
export function rangeDiffUnchanged(output) {
  const rows = String(output ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
  const mismatched = []
  for (const row of rows) {
    const match = /^\d+:\s+[0-9a-f]+\s+(=|!|<|>)\s+(?:\d+:|-:)/.exec(row)
    if (!match || match[1] !== '=') {
      mismatched.push(row)
    }
  }
  return { unchanged: mismatched.length === 0, rows: rows.length, mismatched }
}

/**
 * Rebase the checked-out branch onto `baseRef` after the base moved, and say whether the verdict survives.
 *
 * Why the previous base is an argument: the verdict was formed against that base, and the range-diff has
 * to compare the same series before and after — which needs both bases, not just the new one.
 *
 * Why the gates are re-run here rather than left to the caller: the merged result is a tree nobody gated,
 * whatever the series says, so a rebase without a re-run would hand `merge-if-ready` a verdict about a
 * tree that no longer exists. `rerun` is the caller's own gate function — `local/merge-if-ready.mjs` passes
 * `gatesFor` — and its answer travels in `gates`. The `attemptsCharged: 0` is the other half of §9's rule: a
 * base that moved is not the branch's fault, so this re-run spends none of the item's two gate attempts.
 */
export function rebaseOntoNewBase({
  git,
  previousBase,
  baseRef = previousBase,
  headRef = 'HEAD',
  rerun = null
}) {
  const oldBase = git(['rev-parse', previousBase]).trim()
  const newBase = git(['rev-parse', baseRef]).trim()
  const oldHead = git(['rev-parse', headRef]).trim()
  if (oldBase === newBase) {
    return {
      status: 'unchanged',
      oldBase,
      newBase,
      oldHead,
      newHead: oldHead,
      verdictKept: true,
      rerunGates: false,
      attemptsCharged: 0,
      rangeDiff: ''
    }
  }
  try {
    git(['rebase', newBase])
  } catch (error) {
    // Why a best-effort abort: a conflict leaves the tree mid-rebase, and the caller's next step reads
    // HEAD. A failed abort means the tree is still conflicted, which the status reports.
    let aborted = true
    try {
      git(['rebase', '--abort'])
    } catch {
      aborted = false
    }
    return {
      status: 'conflict',
      oldBase,
      newBase,
      oldHead,
      newHead: oldHead,
      verdictKept: false,
      rerunGates: false,
      attemptsCharged: 0,
      aborted,
      reason: String(error?.message ?? error).split('\n')[0]
    }
  }
  const newHead = git(['rev-parse', headRef]).trim()
  const rangeDiff = git(['range-diff', `${oldBase}..${oldHead}`, `${newBase}..${newHead}`])
  const judged = rangeDiffUnchanged(rangeDiff)
  return {
    status: 'rebased',
    oldBase,
    newBase,
    oldHead,
    newHead,
    verdictKept: judged.unchanged,
    // Why always: the merged result is a tree nobody gated, whatever the series says.
    rerunGates: true,
    attemptsCharged: REBASE_RECHECK_ATTEMPTS_CHARGED,
    gates: rerun ? rerun({ head: newHead, base: newBase, verdictKept: judged.unchanged }) : null,
    rangeDiff,
    mismatched: judged.mismatched
  }
}

/** Runs `body` under the lock, releasing it even when `body` throws. */
export function withMergeLock(options, body) {
  const lock = acquireLock(options)
  if (!lock.ok) {
    return { ok: false, holder: lock.holder }
  }
  try {
    return { ok: true, ...body() }
  } finally {
    releaseLock({ commonDir: options.commonDir, pid: options.pid ?? process.pid })
  }
}

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
}

function commonDir() {
  return git(['rev-parse', '--path-format=absolute', '--git-common-dir']).trim()
}

/**
 * Why `--run <command>` and not `--acquire`/`--release`: a lock is held by a living process, and two CLI
 * verbs that take and release it are two different processes — the acquiring one exits, its pid dies, and the
 * next caller correctly reclaims from it. One verb that holds the lock for the length of the command it
 * wraps is the only shape that means anything from a shell.
 */
function main() {
  const argv = process.argv.slice(2)
  // Why the split: `--run -- gh api …` carries the wrapped command's own flags, so a `--status` or
  // `--rebase` inside it must not be read as this script's verb.
  const separator = argv.indexOf('--')
  const own = separator === -1 ? argv : argv.slice(0, separator)
  const wrapped = separator === -1 ? [] : argv.slice(separator + 1)
  const option = (flag) => {
    const index = own.indexOf(flag)
    return index === -1 ? null : own[index + 1]
  }
  const dir = commonDir()
  if (own.includes('--status')) {
    const holder = readLock(dir)
    console.log(JSON.stringify({ locked: Boolean(holder), holder }, null, 2))
    return
  }
  if (own.includes('--clear-stale')) {
    const result = reclaimIfStale(dir)
    console.log(JSON.stringify(result, null, 2))
    process.exit(result.reclaimed ? 0 : 1)
  }
  if (own.includes('--run')) {
    if (wrapped.length === 0) {
      console.error(
        'merge-lock: --run needs the command after a `--`, as in: --run -- gh api -X PUT repos/<owner>/<repo>/pulls/42/merge -f merge_method=squash -f sha=<head>'
      )
      process.exit(2)
    }
    const lock = acquireLock({
      commonDir: dir,
      revision: option('--revision'),
      note: option('--note'),
      waitMs: Number(option('--wait-ms') ?? 0)
    })
    if (!lock.ok) {
      console.log(JSON.stringify(lock, null, 2))
      process.exit(1)
    }
    let status = 1
    try {
      const result = spawnSync(wrapped[0], wrapped.slice(1), { stdio: 'inherit' })
      status = result.status ?? 1
    } finally {
      releaseLock({ commonDir: dir })
    }
    process.exit(status)
  }
  if (own.includes('--rebase')) {
    const previousBase = option('--previous-base')
    if (!previousBase) {
      console.error(
        'merge-lock: --rebase needs --previous-base, the base the verdict was formed against\n' +
          '(--base defaults to origin/main, never to --previous-base: one ref on both sides always\n' +
          ' resolves to the same SHA and reports "unchanged" without rebasing anything)'
      )
      process.exit(2)
    }
    // Why the lock: this verb rewrites the branch, which is the resource a merge holds.
    const held = acquireLock({ commonDir: dir, revision: git(['rev-parse', 'HEAD']).trim() })
    if (!held.ok) {
      console.log(JSON.stringify({ decision: 'refuse', lock: held }, null, 2))
      process.exit(1)
    }
    let result
    try {
      result = rebaseOntoNewBase({
        git,
        previousBase,
        baseRef: option('--base') ?? 'origin/main'
      })
    } finally {
      releaseLock({ commonDir: dir })
    }
    console.log(JSON.stringify(result, null, 2))
    process.exit(result.verdictKept ? 0 : 1)
  }
  console.error(`usage: node local/merge-lock.mjs --status
       node local/merge-lock.mjs --clear-stale
       node local/merge-lock.mjs --run [--revision <sha>] [--note <text>] [--wait-ms N] -- <command…>
       node local/merge-lock.mjs --rebase --previous-base <ref> [--base origin/main]`)
  process.exit(2)
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main()
}

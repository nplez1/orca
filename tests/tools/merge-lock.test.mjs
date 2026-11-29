// One merge at a time, and the rebase that keeps a verdict. Real repositories: `range-diff` and `rebase`
// are the subject, and a stubbed git would assert the stub.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { afterEach, describe, expect, it } from 'vitest'
import {
  REBASE_RECHECK_ATTEMPTS_CHARGED,
  acquireLock,
  holderAlive,
  lockPath,
  rangeDiffUnchanged,
  readLock,
  rebaseOntoNewBase,
  reclaimIfStale,
  releaseLock
} from '../../local/merge-lock.mjs'
import { tempGitRepo } from '../../local/sync/lib/temp-git-repo.mjs'

const dirs = []
const repos = []

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
  for (const repo of repos.splice(0)) {
    repo.remove()
  }
})

function tmp() {
  const dir = mkdtempSync(join(tmpdir(), 'orca-merge-lock-'))
  dirs.push(dir)
  return dir
}

function repo(prefix = 'orca-merge-') {
  const created = tempGitRepo(prefix)
  repos.push(created)
  return created
}

/** `tempGitRepo` is variadic; `rebaseOntoNewBase` takes one argv array. */
const gitOf = (created) => (args) => created.git(...args)

describe('the merge lock', () => {
  it('is taken by one process at a time, and names its holder', () => {
    const dir = tmp()
    const first = acquireLock({
      commonDir: dir,
      revision: 'a'.repeat(40),
      note: 'pr 1',
      pid: process.pid
    })
    expect(first.ok).toBe(true)
    expect(readLock(dir)).toMatchObject({ pid: process.pid, note: 'pr 1' })

    const second = acquireLock({
      commonDir: dir,
      revision: 'b'.repeat(40),
      pid: process.pid + 1,
      waitMs: 0
    })
    expect(second.ok).toBe(false)
    expect(second.holder).toMatchObject({ pid: process.pid, note: 'pr 1' })
  })

  it('releases only for the holder that took it', () => {
    const dir = tmp()
    acquireLock({ commonDir: dir, pid: process.pid })
    expect(releaseLock({ commonDir: dir, pid: process.pid + 1 }).released).toBe(false)
    expect(readLock(dir)).not.toBeNull()
    expect(releaseLock({ commonDir: dir, pid: process.pid }).released).toBe(true)
    expect(readLock(dir)).toBeNull()
  })

  // A killed run must not hold the next merge for half an hour.
  it('reclaims a lock whose holder is gone, and keeps one whose holder is alive', () => {
    const dir = tmp()
    expect(holderAlive({ pid: 4321, at: Date.now() })).toBe(false)
    expect(holderAlive({ pid: 4321, at: Date.now() }, { alive: () => true })).toBe(true)
    expect(holderAlive({ pid: 4321, at: Date.now() - 60 * 60 * 1000 }, { alive: () => true })).toBe(
      false
    )

    acquireLock({ commonDir: dir, pid: 999_999_999 })
    expect(reclaimIfStale(dir)).toMatchObject({ reclaimed: true })
    expect(readLock(dir)).toBeNull()

    const held = acquireLock({ commonDir: dir, pid: 999_999_999 })
    expect(held.ok).toBe(true)
    expect(reclaimIfStale(dir, { alive: () => true })).toMatchObject({ reclaimed: false })
    expect(lockPath(dir)).toContain('orca-merge')
  })

  it('answers busy rather than blocking forever when the wait runs out', () => {
    const dir = tmp()
    acquireLock({ commonDir: dir, pid: process.pid })
    const start = Date.now()
    const attempt = acquireLock({ commonDir: dir, pid: process.pid, waitMs: 1, pollMs: 1 })
    expect(attempt.ok).toBe(false)
    expect(Date.now() - start).toBeLessThan(5000)
  })

  // Why: a lock file with no `at` compared NaN to NaN, which reads as "a different holder", so neither the
  // acquire path nor --clear-stale could ever remove it.
  it('reclaims a damaged lock that names no time and no pid', () => {
    const dir = tmp()
    mkdirSync(join(dir, 'orca-merge'), { recursive: true })
    writeFileSync(lockPath(dir), '{}\n')
    expect(reclaimIfStale(dir).reclaimed).toBe(true)
    expect(readLock(dir)).toBeNull()
  })

  // Why: the reclaim is serialised under its own guard, so a second reclaimer gets nothing rather than
  // deleting the fresh lock the first one linked.
  it('lets one reclaimer through and tells the other to wait', () => {
    const dir = tmp()
    acquireLock({ commonDir: dir, pid: 999_999_999 })
    const first = reclaimIfStale(dir)
    expect(first.reclaimed).toBe(true)
    const second = reclaimIfStale(dir)
    expect(second.reclaimed).toBe(false)
  })
})

describe('reading a range-diff', () => {
  it('counts an unchanged series as unchanged, which is what the empty output really means', () => {
    const output = '1:  a002b89 = 1:  94d222a add g\n2:  5681c05 = 2:  5eac039 add h\n'
    expect(rangeDiffUnchanged(output)).toMatchObject({ unchanged: true, rows: 2 })
    expect(rangeDiffUnchanged('')).toMatchObject({ unchanged: true, rows: 0 })
  })

  it('counts a rewritten, dropped or added patch as a change', () => {
    for (const output of [
      '1:  a002b89 ! 1:  94d222a add g\n',
      '1:  a002b89 = 1:  94d222a add g\n2:  5681c05 < -:  ------- add h\n-:  ------- > 2:  eed247e add g\n',
      'garbage this reader cannot parse\n'
    ]) {
      expect(rangeDiffUnchanged(output).unchanged).toBe(false)
    }
  })
})

describe('a rebase onto a moved base', () => {
  /** A branch with two commits, and `main` moved on underneath it. */
  const movedBase = (created) => {
    created.write({ 'f.txt': 'base\n' })
    created.commit('base', {})
    const oldBase = created.git('rev-parse', 'main')
    created.git('checkout', '-q', '-b', 'feat')
    created.commit('add g', { 'g.txt': 'one\n' })
    created.commit('add h', { 'h.txt': 'two\n' })
    const oldHead = created.git('rev-parse', 'HEAD')
    created.git('checkout', '-q', 'main')
    created.commit('main moves', { 'i.txt': 'three\n' })
    created.git('checkout', '-q', 'feat')
    return { oldBase, oldHead, newBase: created.git('rev-parse', 'main') }
  }

  it('keeps the verdict when the series is unchanged, and charges no gate attempt', () => {
    const created = repo()
    const { oldBase, oldHead } = movedBase(created)
    const result = rebaseOntoNewBase({
      git: gitOf(created),
      previousBase: oldBase,
      baseRef: 'main'
    })
    expect(result.status).toBe('rebased')
    expect(result.verdictKept).toBe(true)
    expect(result.rerunGates).toBe(true)
    expect(result.attemptsCharged).toBe(REBASE_RECHECK_ATTEMPTS_CHARGED)
    expect(result.attemptsCharged).toBe(0)
    expect(result.newHead).not.toBe(oldHead)
  })

  // Why a dropped patch voids it too: the base now carries a commit the branch also had, so what lands is
  // not the series that was reviewed.
  it('voids the verdict when the rebase leaves out a patch', () => {
    const created = repo()
    created.write({ 'f.txt': 'base\n' })
    created.commit('base', {})
    const oldBase = created.git('rev-parse', 'main')
    created.git('checkout', '-q', '-b', 'feat')
    created.commit('add g', { 'g.txt': 'same\n' })
    created.commit('add h', { 'h.txt': 'two\n' })
    created.git('checkout', '-q', 'main')
    created.commit('main adds g too', { 'g.txt': 'same\n' })
    created.git('checkout', '-q', 'feat')

    const result = rebaseOntoNewBase({
      git: gitOf(created),
      previousBase: oldBase,
      baseRef: 'main'
    })
    expect(result.verdictKept).toBe(false)
    expect(result.rerunGates).toBe(true)
    expect(result.attemptsCharged).toBe(0)
  })

  // Why the re-run is inside the rebase: the merged result is a tree nobody gated, so the gates have to run
  // against the new head before a merge may use the verdict.
  it('re-runs the gates after a rebase, and not at all when the rebase conflicted', () => {
    const created = repo()
    const { oldBase } = movedBase(created)
    const calls = []
    const rerun = (state) => {
      calls.push(state)
      return { unit: { ok: true }, lint: { ok: true } }
    }
    const result = rebaseOntoNewBase({
      git: gitOf(created),
      previousBase: oldBase,
      baseRef: 'main',
      rerun
    })
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ head: result.newHead, verdictKept: true })
    expect(result.gates).toEqual({ unit: { ok: true }, lint: { ok: true } })
    expect(result.attemptsCharged).toBe(0)
  })

  it('does nothing, and keeps the verdict, when the base has not moved', () => {
    const created = repo()
    const head = created.commit('base', { 'a.txt': 'a\n' })
    const result = rebaseOntoNewBase({ git: gitOf(created), previousBase: 'main', baseRef: 'main' })
    expect(result).toMatchObject({ status: 'unchanged', verdictKept: true, rerunGates: false })
    expect(result.newHead).toBe(head)
  })

  it('aborts a conflicting rebase and leaves the branch where it was', () => {
    const created = repo()
    created.write({ 'f.txt': 'base\n' })
    created.commit('base', {})
    const oldBase = created.git('rev-parse', 'main')
    created.git('checkout', '-q', '-b', 'feat')
    const oldHead = created.commit('branch edit', { 'f.txt': 'branch\n' })
    created.git('checkout', '-q', 'main')
    created.commit('main edit', { 'f.txt': 'main\n' })
    created.git('checkout', '-q', 'feat')

    const result = rebaseOntoNewBase({
      git: gitOf(created),
      previousBase: oldBase,
      baseRef: 'main'
    })
    expect(result).toMatchObject({ status: 'conflict', verdictKept: false, aborted: true })
    expect(created.git('rev-parse', 'HEAD')).toBe(oldHead)
    expect(created.git('status', '--porcelain')).toBe('')
  })
})

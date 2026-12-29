import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { allowlistFingerprint } from '../../local/gate-verdict-cache.mjs'
import { REVIEWER } from '../../local/pr-body-claims.mjs'
import { conflictBases, stateForItem } from '../../local/lib/loop-inputs.mjs'
import { alreadyActed, buildState } from '../../local/lib/loop-records.mjs'
import { nextAction } from '../../local/lib/loop-state-table.mjs'

// What §4's rows are handed: the base-repro answer, the conflict bases each row is spent against, and the
// verdict a blocked artifact carries. Each fixture is written here rather than derived from the reader it
// tests, because a case built from the reader's own output passes whatever the reader said.

const originalCwd = process.cwd()
const dirs = []

afterEach(() => {
  process.chdir(originalCwd)
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function tempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

/**
 * A repository one commit past `origin/main`, with the fork's own allowlist in it. Why a repository and not a
 * fake: `base-repro` answers by comparing cached verdicts at the head and at the merge-base, so both revisions
 * and the allowlist blob they are keyed by have to be real.
 */
function tempRepo() {
  const dir = tempDir('orca-loop-inputs-')
  git(dir, ['init', '-b', 'main'])
  git(dir, ['config', 'user.email', 'test@example.invalid'])
  git(dir, ['config', 'user.name', 'loop inputs test'])
  mkdirSync(join(dir, 'local'), { recursive: true })
  copyFileSync(
    join(originalCwd, 'local/unit-known-red.json'),
    join(dir, 'local/unit-known-red.json')
  )
  writeFileSync(join(dir, 'a.txt'), 'one\n')
  git(dir, ['add', '-A'])
  git(dir, ['commit', '-m', 'base'])
  git(dir, ['update-ref', 'refs/remotes/origin/main', git(dir, ['rev-parse', 'HEAD'])])
  writeFileSync(join(dir, 'a.txt'), 'two\n')
  git(dir, ['add', '-A'])
  git(dir, ['commit', '-m', 'head'])
  return { dir, head: git(dir, ['rev-parse', 'HEAD']), commonDir: join(dir, '.git') }
}

/** A cached gate verdict for one revision, keyed the way the gate keys it (revision + allowlist bytes). */
function writeUnitVerdict({ repo, revision, unexpected }) {
  const allowlist = readFileSync(join(repo.dir, 'local/unit-known-red.json'))
  const fingerprint = allowlistFingerprint(allowlist)
  mkdirSync(join(repo.commonDir, 'orca-gate'), { recursive: true })
  writeFileSync(
    join(repo.commonDir, 'orca-gate', `${revision.slice(0, 12)}-${fingerprint}.json`),
    JSON.stringify({
      revision,
      clean: true,
      exitCode: 1,
      unexpected,
      known: [],
      flaky: [],
      counts: { failed: unexpected.length }
    })
  )
}

function writeLintVerdict(commonDir, revision, failed) {
  mkdirSync(join(commonDir, 'orca-lint'), { recursive: true })
  writeFileSync(
    join(commonDir, 'orca-lint', `${revision.slice(0, 12)}.json`),
    JSON.stringify({ revision, allPassed: false, failed, knownRedSteps: [], steps: [] })
  )
}

function item(number = 7) {
  return {
    number,
    status: 'working',
    doneMeans: 'auto',
    version: 3,
    owner: { botId: 'b1', name: 'Hermes' },
    links: []
  }
}

async function stateFor(repo, overrides = {}) {
  process.chdir(repo.dir)
  const loopDir = join(repo.dir, 'loop')
  const context = {
    commonDir: repo.commonDir,
    loopDir,
    events: [],
    hold: false,
    mergeHold: false,
    holdRecord: null,
    now: Date.parse('2026-11-29T00:00:00.000Z'),
    ...overrides.context
  }
  const { state } = await stateForItem({
    item: overrides.item ?? item(),
    options: { head: repo.head, orca: '/nonexistent-orca' },
    context
  })
  return { state, context, loopDir }
}

it('every base a conflict was logged against counts once, and only for its own item', () => {
  const head = 'a'.repeat(40)
  const events = [
    { item: 7, row: 'pr-open-conflict-first', head, conflict: true, baseRefOid: 'b'.repeat(40) },
    { item: 7, row: 'pr-open-conflict-first', head, conflict: true, baseRefOid: 'b'.repeat(40) },
    { item: 7, row: 'pr-open-ci-red', head, conflict: false, baseRefOid: 'c'.repeat(40) },
    { item: 8, row: 'pr-open-conflict-first', head, conflict: true, baseRefOid: 'c'.repeat(40) }
  ]
  expect(conflictBases(events, 7)).toEqual(['b'.repeat(40)])
  expect(conflictBases(events, 8)).toEqual(['c'.repeat(40)])
  expect(conflictBases([], 7)).toEqual([])
})

it('spends the first-conflict row per base, so a rebase that left the head alone cannot swallow the next one', () => {
  const head = 'a'.repeat(40)
  const baseA = 'b'.repeat(40)
  const baseB = 'c'.repeat(40)
  const events = [
    {
      item: 7,
      row: 'pr-open-conflict-first',
      act: 'rebase',
      head,
      conflict: true,
      baseRefOid: baseA,
      ok: true
    },
    { item: 7, row: 'pr-open-ci-red', act: 'fix', head, ok: true }
  ]
  // The rebase could not resolve the conflict, so the head is unchanged: a head-keyed row is spent for ever.
  expect(
    alreadyActed(events, { item: 7, row: 'pr-open-conflict-first', head, baseRefOid: baseA })
  ).toBe(true)
  expect(
    alreadyActed(events, { item: 7, row: 'pr-open-conflict-first', head, baseRefOid: baseB })
  ).toBe(false)
  // A row that acts on the branch, not on a base, stays spent once per head.
  expect(alreadyActed(events, { item: 7, row: 'pr-open-ci-red', head, baseRefOid: baseB })).toBe(
    true
  )

  const first = buildState({
    item: item(),
    stage: 'pr-open',
    head: { sha: head },
    disposition: 'auto',
    ci: 'pending',
    base: {
      conflict: true,
      moved: false,
      baseRefOid: baseB,
      conflictBases: conflictBases(events, 7),
      conflictCount: 1
    }
  })
  expect(nextAction(first)).toMatchObject({ row: 'pr-open-conflict-first', act: 'rebase' })

  // The second base is logged, so the count §7 cause 5 reads reaches two and the stop is raised.
  const second = {
    ...first,
    base: { ...first.base, conflictBases: [baseA, baseB], conflictCount: 2 }
  }
  expect(nextAction(second)).toMatchObject({ row: 'pr-open-conflict-second', stop: 5 })
})

it('never reads an unrecorded base-repro verdict as an unfixable gate failure', async () => {
  const repo = tempRepo()
  // A lint-only failure: the head has a lint marker and a failing unit verdict, and the base has no verdict
  // at all — so `base-repro` can only answer `could-not-run`.
  writeLintVerdict(repo.commonDir, repo.head, ['check:readme-local-links'])
  writeUnitVerdict({
    repo,
    revision: repo.head,
    unexpected: [{ file: 'src/a.test.ts', test: 'a case' }]
  })
  const { state } = await stateFor(repo)

  expect(state.gates).toMatchObject({ verdict: 'fail', lint: 'fail' })
  expect(state.gates.baseRepro).toBe('could-not-run')
  // Absence of a verdict is not evidence against the item: a failed gate with no base answer is the branch's.
  expect(state.gates.fixable).toBe(true)
  expect(nextAction(state)).toMatchObject({ row: 'gates-fail-fixable', act: 'fix' })
})

it('names a red base from the hold flag record, and a gate failure only when this head has a marker', async () => {
  const repo = tempRepo()
  const red = await stateFor(repo, { context: { holdRecord: { source: 'base-health' } } })
  expect(red.state.baseRed).toBe(true)
  const owner = await stateFor(repo, { context: { holdRecord: { source: 'owner' } } })
  expect(owner.state.baseRed).toBe(false)

  // No marker for this head: nothing ran, so the gates are unknown rather than failed.
  expect(red.state.gates).toBeNull()
})

it('does not read a blocked verdict as a clean review, even with every finding resolved', async () => {
  const repo = tempRepo()
  mkdirSync(join(repo.commonDir, 'orca-review-verdicts'), { recursive: true })
  writeFileSync(
    join(repo.commonDir, 'orca-review-verdicts', `${repo.head.slice(0, 12)}.json`),
    JSON.stringify({
      version: 1,
      head: repo.head,
      verdict: 'blocked',
      reviewer: `${REVIEWER.provider}/${REVIEWER.alias}`,
      thinking: 'high',
      findings: [{ id: 'F1', severity: 'SHOULD-FIX', file: 'src/a.ts', line: 4, resolved: true }]
    })
  )
  const { state } = await stateFor(repo, {
    context: {
      events: [{ item: 7, head: repo.head, row: 'in-progress-head-clean', act: 'review' }]
    }
  })

  expect(state.stage).toBe('review')
  // The reviewer's word governs: the block is open work, so the loop fixes rather than closing on it.
  expect(state.openFindings).toBeGreaterThan(0)
  expect(nextAction(state)).toMatchObject({ row: 'review-findings-open', act: 'fix' })
})

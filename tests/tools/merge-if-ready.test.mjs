// Every precondition of the merge decision, one fixture each. Two are named in the spec and get their own
// end-to-end case: zero CI checks is not green, and a MINOR-only delta keeps the verdict.
//
// Why a claim line is a test of its own: the whole boundary exists because a PR body's "Reviewed by" prose
// is not evidence, and a regression that starts reading it would look like an improvement to the merge rate.

import { afterEach, describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  DEFAULT_REQUIRED_CHECKS,
  REPOSITORY,
  SHADOW_LIMIT,
  checkProblem,
  evaluateMerge,
  fetchTarget,
  gatesFor,
  parseDoneMeans,
  recordShadowDecision,
  shadowState
} from '../../local/merge-if-ready.mjs'
import { REVIEWER } from '../../local/pr-body-claims.mjs'
import {
  coveringArtifact,
  reviewScopeProblem,
  storeArtifact
} from '../../local/review-verdict-artifact.mjs'
import { tempGitRepo } from '../../local/sync/lib/temp-git-repo.mjs'

const repos = []

afterEach(() => {
  for (const repo of repos.splice(0)) {
    repo.remove()
  }
})

function repo(prefix = 'orca-merge-if-ready-') {
  const created = tempGitRepo(prefix)
  repos.push(created)
  return created
}

const HEAD = 'd'.repeat(40)
const artifact = (overrides = {}) => ({
  version: 1,
  head: HEAD,
  base: 'e'.repeat(40),
  reviewer: `${REVIEWER.provider}/${REVIEWER.alias}`,
  thinking: 'high',
  verdict: 'clean',
  findings: [],
  ...overrides
})
const greenChecks = DEFAULT_REQUIRED_CHECKS.map((name) => ({ name, state: 'SUCCESS' }))
const WORKFLOW = join(import.meta.dirname, '../../.github/workflows/fork-pr-gates.yml')

/** The job-level `name:` of each job in a workflow: the check name a pull request's head reports. */
function gateJobNames(text) {
  const jobs = text.split(/^jobs:\s*$/m)[1] ?? ''
  const blocks = jobs.split(/^ {2}[A-Za-z0-9_-]+:\s*$/m).slice(1)
  return blocks.map((block) => block.match(/^ {4}name: '([^']+)'/m)?.[1]).filter(Boolean)
}

/** Everything a merge needs, so each case below refuses for exactly the one thing it changes. */
const ready = (overrides = {}) => ({
  head: HEAD,
  base: 'e'.repeat(40),
  pr: 42,
  hold: { active: false },
  doneMeans: 'auto',
  guarded: { disposition: null, forced: [], problems: [] },
  baseInputs: { problems: [] },
  baseHealth: { status: 'green', red: false },
  artifact: artifact(),
  artifactProblemText: null,
  coverage: { covered: true, uncovered: [], delta: [] },
  gates: {
    unit: { ok: true, reason: 'gate 1 not required — targeted' },
    lint: { ok: true, reason: null }
  },
  checks: greenChecks,
  shadow: { enabled: false, count: SHADOW_LIMIT, limit: SHADOW_LIMIT },
  lock: { ok: true },
  ...overrides
})

describe('the disposition the item records', () => {
  it('reads the enum, in either spelling, and a JSON object carrying it', () => {
    expect(parseDoneMeans('auto')).toEqual({ ok: true, disposition: 'auto' })
    expect(parseDoneMeans(' pr-only ')).toEqual({ ok: true, disposition: 'pr-only' })
    expect(parseDoneMeans('{"disposition":"auto"}')).toEqual({ ok: true, disposition: 'auto' })
  })

  // §5: a missing or unparseable doneMeans refuses; it never defaults to auto.
  it('refuses a missing, empty, non-JSON or unknown value', () => {
    for (const value of [null, undefined, '', '   ', 'sure', '{"disposition":', '{}']) {
      expect(parseDoneMeans(value).ok).toBe(false)
    }
    expect(parseDoneMeans('{"disposition":').problem).toMatch(/not JSON/)
    expect(parseDoneMeans('merge it').problem).toMatch(/neither "auto" nor "pr-only"/)
  })
})

describe('CI: the named checks, present and green', () => {
  it('is green when every named check reported success', () => {
    expect(checkProblem(greenChecks, DEFAULT_REQUIRED_CHECKS)).toBeNull()
  })

  // Why the zero-check case is its own rule: with an empty list "all reported checks are green" is
  // vacuously true, which merges a branch CI never looked at.
  it('is not green with zero checks, whatever is required', () => {
    expect(checkProblem([], DEFAULT_REQUIRED_CHECKS)).toMatch(/zero checks is not green/)
    expect(checkProblem(null, DEFAULT_REQUIRED_CHECKS)).toMatch(/zero checks/)
  })

  it('is not green when a required check never reported', () => {
    const reported = [{ name: 'fork-pr-gates: typecheck', state: 'SUCCESS' }]
    expect(checkProblem(reported, DEFAULT_REQUIRED_CHECKS)).toMatch(
      /"fork-pr-gates: changed lines" is not present/
    )
  })

  it('is not green when a required check failed, is pending, or was skipped', () => {
    for (const state of ['FAILURE', 'PENDING', 'SKIPPED', 'NEUTRAL', '']) {
      const checks = greenChecks.map((check) =>
        check.name === 'fork-pr-gates: lint gate' ? { ...check, state } : check
      )
      expect(checkProblem(checks, DEFAULT_REQUIRED_CHECKS)).toMatch(
        /is (failure|pending|skipped|neutral|in an unknown state)/
      )
    }
  })

  // Why the workflow is the oracle: a job renamed there is a requirement that can never be satisfied, and
  // every other case here builds its checks from the constant, so it would stay green through the rename.
  it('names jobs that exist in fork-pr-gates.yml', () => {
    const text = readFileSync(join(WORKFLOW), 'utf8')
    expect(gateJobNames(text)).toEqual(expect.arrayContaining(DEFAULT_REQUIRED_CHECKS))
    expect(gateJobNames(text).length).toBeGreaterThanOrEqual(DEFAULT_REQUIRED_CHECKS.length)
  })

  it('refuses to call anything green with no required check named', () => {
    expect(checkProblem(greenChecks, [])).toMatch(/no required checks are named/)
  })

  it('matches a workflow-qualified requirement and a matrix-suffixed job name', () => {
    const checks = [{ name: 'lint (macos)', state: 'SUCCESS', workflow: 'Fork PR gates' }]
    expect(checkProblem(checks, ['Fork PR gates / lint'])).toBeNull()
  })
})

describe('gates 1 and 3, reusing open-pr’s diff-scope rule', () => {
  const graders = (required) => ({
    unitVerdict: () =>
      required
        ? { ok: true, verdict: { revision: HEAD } }
        : { ok: false, reason: 'no cached verdict' },
    lintProblem: () => null
  })

  it('does not require the suite for an ordinary src change', () => {
    const gates = gatesFor({
      head: HEAD,
      changedPaths: ['src/main/git/service.ts'],
      allowlistText: '{}',
      gateInputs: 'inputs',
      commonDir: '/nowhere',
      ...graders(true)
    })
    expect(gates.unit.ok).toBe(true)
    expect(gates.unit.reason).toMatch(/gate 1 not required/)
  })

  it('requires it for a global input, and refuses when it has not passed', () => {
    const gates = gatesFor({
      head: HEAD,
      changedPaths: ['src/shared/config.ts'],
      allowlistText: '{}',
      gateInputs: 'inputs',
      commonDir: '/nowhere',
      ...graders(false)
    })
    expect(gates.scope.required).toBe(true)
    expect(gates.unit).toMatchObject({ ok: false, reason: 'no cached verdict' })
  })

  it('carries the lint refusal through', () => {
    const gates = gatesFor({
      head: HEAD,
      changedPaths: ['docs/x.md'],
      allowlistText: '{}',
      gateInputs: 'inputs',
      commonDir: '/nowhere',
      unitVerdict: () => ({ ok: true }),
      lintProblem: () => 'no full lint verdict for this head'
    })
    expect(gates.lint).toMatchObject({ ok: false, reason: 'no full lint verdict for this head' })
  })
})

describe('the decision', () => {
  it('merges when every precondition holds', () => {
    const decision = evaluateMerge(ready())
    expect(decision).toMatchObject({ decision: 'merge', merge: true, refusals: [] })
  })

  it('refuses on the global hold, naming its source', () => {
    const decision = evaluateMerge(
      ready({ hold: { active: true, reason: 'base red', source: 'hermes' } })
    )
    expect(decision.merge).toBe(false)
    expect(decision.refusals).toEqual([expect.stringContaining('global hold is set (hermes)')])
  })

  it('refuses when a guarded path forces pr-only, naming the path', () => {
    const decision = evaluateMerge(
      ready({
        guarded: {
          disposition: 'pr-only',
          forced: [{ path: 'config/.bun-version', reason: 'config/ decides the gates' }],
          problems: []
        }
      })
    )
    expect(decision.refusals).toEqual([expect.stringContaining('config/.bun-version')])
  })

  it('refuses an unreadable diff, a missing doneMeans and a pr-only disposition', () => {
    expect(
      evaluateMerge(
        ready({
          guarded: { disposition: null, forced: [], problems: ['no changed-path evidence'] }
        })
      ).refusals
    ).toEqual([expect.stringContaining('guarded paths: no changed-path evidence')])
    expect(evaluateMerge(ready({ doneMeans: null })).refusals).toEqual([
      expect.stringContaining('no doneMeans')
    ])
    expect(evaluateMerge(ready({ doneMeans: 'pr-only' })).refusals).toEqual([
      expect.stringContaining('disposition is "pr-only"')
    ])
  })

  it('refuses a red base, one it cannot prove green, and unreadable base inputs', () => {
    expect(evaluateMerge(ready({ baseHealth: { status: 'red', red: true } })).refusals).toEqual([
      expect.stringContaining('the base is red')
    ])
    // Why unknown refuses too: recording "base unknown" as a pass is the zero-checks mistake on the base.
    expect(
      evaluateMerge(ready({ baseHealth: { status: 'unknown', red: false } })).refusals
    ).toEqual([expect.stringContaining('no green unit-gate and lint verdicts')])
    expect(
      evaluateMerge(
        ready({ baseInputs: { problems: ['cannot read local/unit-known-red.json at the base'] } })
      ).refusals
    ).toEqual([expect.stringContaining('base inputs: cannot read')])
  })

  // Why: `--match-head-commit` pins the head only, so a head that does not contain the base lands a tree
  // nobody gated.
  it('refuses a head that does not contain the base', () => {
    const decision = evaluateMerge(
      ready({ baseAncestry: { ok: false, reason: 'eeeeeeeeee is not an ancestor of dddddddddd' } })
    )
    expect(decision.refusals).toEqual([expect.stringContaining('does not contain the base')])
  })

  it('refuses an artifact whose review scope is not this pull request’s', () => {
    const decision = evaluateMerge(
      ready({ scope: { ok: false, reason: 'the review was formed against a parent branch' } })
    )
    expect(decision.refusals).toEqual([expect.stringContaining("artifact's review scope")])
  })

  it('refuses with no artifact, a blocked artifact, or an unresolved blocking finding', () => {
    expect(
      evaluateMerge(ready({ artifact: null, coverage: { covered: false, uncovered: [] } })).refusals
    ).toEqual([expect.stringContaining('no parsed verdict artifact')])
    expect(
      evaluateMerge(
        ready({ artifactProblemText: 'the verdict artifact for dddddddddd is "blocked"' })
      ).refusals
    ).toEqual([expect.stringContaining('"blocked"')])
  })

  it('refuses an uncovered delta, naming the commit that voided the verdict', () => {
    const decision = evaluateMerge(
      ready({
        artifact: artifact({ head: 'f'.repeat(40) }),
        coverage: {
          covered: false,
          uncovered: [{ sha: 'abcdef1234', subject: 'a fix', file: 'src/other.ts', lines: '7' }]
        }
      })
    )
    expect(decision.refusals).toEqual([expect.stringContaining('src/other.ts:7')])
  })

  it('passes a covered delta and says how many commits it absorbed', () => {
    const decision = evaluateMerge(
      ready({
        artifact: artifact({ head: 'f'.repeat(40) }),
        coverage: { covered: true, uncovered: [], delta: [{ sha: 'a' }, { sha: 'b' }] }
      })
    )
    expect(decision.merge).toBe(true)
    expect(decision.passes).toContain('covered delta: 2 commit(s) since ffffffffff')
  })

  it('refuses a gate that has not passed, and CI that is not green', () => {
    expect(
      evaluateMerge(
        ready({ gates: { unit: { ok: false, reason: 'no cached verdict' }, lint: { ok: true } } })
      ).refusals
    ).toEqual([expect.stringContaining('gate 1 (unit) has not passed')])
    expect(
      evaluateMerge(
        ready({ gates: { unit: { ok: true }, lint: { ok: false, reason: 'lint FAILED' } } })
      ).refusals
    ).toEqual([expect.stringContaining('gate 3 (lint)')])
    expect(evaluateMerge(ready({ checks: [] })).refusals).toEqual([
      expect.stringContaining('zero checks is not green')
    ])
    expect(
      evaluateMerge(ready({ checksProblem: '`gh pr checks 42` could not be read' })).refusals
    ).toEqual([expect.stringContaining('could not be read')])
  })

  it('refuses while another merge holds the lock', () => {
    const decision = evaluateMerge(
      ready({ lock: { ok: false, holder: { pid: 4242, note: 'pr 41' } } })
    )
    expect(decision.refusals).toEqual([expect.stringContaining('pid 4242')])
  })

  it('collects every refusal rather than the first, so one tick reports all of them', () => {
    const decision = evaluateMerge(
      ready({ doneMeans: null, checks: [], hold: { active: true, reason: 'stop' } })
    )
    expect(decision.refusals.length).toBe(3)
  })

  // The named regression: prose in the PR body is not an input to this decision.
  it('does not merge on a PR body claim line', () => {
    const claim = `Reviewed by ${REVIEWER.name}, ${REVIEWER.thinking}: R1 (2 blocking fixed), delta clean on R2`
    const decision = evaluateMerge({ ...ready({ artifact: null }), body: claim })
    expect(decision.merge).toBe(false)
    expect(decision.refusals).toEqual([
      expect.stringContaining('a review claim in a PR body is not a verdict')
    ])
  })
})

describe('shadow mode', () => {
  const commonDir = () => join(repo().dir, '.git')

  it('logs the first ten decisions and merges nothing', () => {
    const dir = commonDir()
    expect(shadowState({ commonDir: dir })).toMatchObject({
      enabled: true,
      count: 0,
      limit: SHADOW_LIMIT
    })
    const decision = evaluateMerge(ready({ shadow: shadowState({ commonDir: dir }) }))
    expect(decision).toMatchObject({ decision: 'shadow-log', merge: false, shadow: true })

    recordShadowDecision({ commonDir: dir, entry: { pr: 42, head: HEAD } })
    expect(shadowState({ commonDir: dir })).toMatchObject({ count: 1, enabled: true })
  })

  // Why: a ticker re-deciding one pull request every two minutes would otherwise burn all ten on one PR,
  // which is not what the ten merges are meant to measure.
  it('counts one pull request and head once', () => {
    const dir = commonDir()
    for (let tick = 0; tick < 5; tick += 1) {
      recordShadowDecision({ commonDir: dir, entry: { pr: 42, head: HEAD } })
    }
    expect(shadowState({ commonDir: dir })).toMatchObject({ count: 1, enabled: true })
    recordShadowDecision({ commonDir: dir, entry: { pr: 42, head: 'f'.repeat(40) } })
    expect(shadowState({ commonDir: dir }).count).toBe(2)
  })

  it('stops shadowing after the limit, so the eleventh decision merges', () => {
    const dir = commonDir()
    for (let index = 0; index < SHADOW_LIMIT; index += 1) {
      recordShadowDecision({ commonDir: dir, entry: { pr: index } })
    }
    const shadow = shadowState({ commonDir: dir })
    expect(shadow.enabled).toBe(false)
    expect(evaluateMerge(ready({ shadow }))).toMatchObject({ decision: 'merge', merge: true })
    // The log stays bounded, because a shadow log nobody reads is how a counter becomes a file.
    expect(shadow.log).toHaveLength(SHADOW_LIMIT)
  })
})

describe('a MINOR-only delta, end to end', () => {
  const gitOf = (created) => (args) => created.git(...args)
  const lines = (overrides = {}) =>
    Array.from({ length: 12 }, (_, index) => overrides[index + 1] ?? `line ${index + 1}`)
      .join('\n')
      .concat('\n')

  it('keeps the verdict for a commit that fixes the MINOR, and merges', () => {
    const created = repo()
    const reviewed = created.commit('branch', { 'local/thing.mjs': lines() })
    const head = created.commit('fix the minor', { 'local/thing.mjs': lines({ 5: 'fixed' }) })
    const commonDir = join(created.dir, '.git')
    storeArtifact({
      commonDir,
      artifact: artifact({
        head: reviewed,
        findings: [
          { id: 'm1', severity: 'MINOR', file: 'local/thing.mjs', line: 5, resolved: true }
        ]
      })
    })
    const coverage = coveringArtifact({ commonDir, head, gitRun: gitOf(created) })
    expect(coverage.covered).toBe(true)

    const decision = evaluateMerge(ready({ head, artifact: coverage.artifact, coverage }))
    expect(decision.merge).toBe(true)
  })

  it('voids it for a commit that touches a line no MINOR finding named', () => {
    const created = repo()
    const reviewed = created.commit('branch', { 'local/thing.mjs': lines() })
    const head = created.commit('refactor elsewhere', {
      'local/thing.mjs': lines({ 9: 'rewritten' })
    })
    const commonDir = join(created.dir, '.git')
    storeArtifact({
      commonDir,
      artifact: artifact({
        head: reviewed,
        findings: [
          { id: 'm1', severity: 'MINOR', file: 'local/thing.mjs', line: 5, resolved: true }
        ]
      })
    })
    const coverage = coveringArtifact({ commonDir, head, gitRun: gitOf(created) })
    const decision = evaluateMerge(ready({ head, artifact: coverage.artifact, coverage }))
    expect(decision.merge).toBe(false)
    expect(decision.refusals).toEqual([expect.stringContaining('local/thing.mjs:9')])
  })
})

describe('the review scope against the pull request', () => {
  const gitOf = (created) => (args) => created.git(...args)

  it('accepts a review formed at the point the branch leaves the base', () => {
    const created = repo()
    const fork = created.commit('main', { 'a.txt': 'a\n' })
    created.git('checkout', '-q', '-b', 'feat')
    const head = created.commit('feat', { 'b.txt': 'b\n' })
    expect(
      reviewScopeProblem({
        artifact: artifact({ base: fork }),
        base: fork,
        head,
        gitRun: gitOf(created)
      })
    ).toEqual({ ok: true })
  })

  it('refuses a review of a parent branch, whose diff would drag that branch in unreviewed', () => {
    const created = repo()
    const fork = created.commit('main', { 'a.txt': 'a\n' })
    created.git('checkout', '-q', '-b', 'parent')
    const parent = created.commit('parent', { 'p.txt': 'p\n' })
    created.git('checkout', '-q', '-b', 'child')
    const head = created.commit('child', { 'c.txt': 'c\n' })
    const scope = reviewScopeProblem({
      artifact: artifact({ base: parent }),
      base: fork,
      head,
      gitRun: gitOf(created)
    })
    expect(scope.ok).toBe(false)
    expect(scope.reason).toMatch(/ahead of .* merges unreviewed/)
  })

  it('refuses an artifact with no base recorded, and pins the repository', () => {
    expect(
      reviewScopeProblem({ artifact: artifact({ base: null }), base: 'x', head: 'y' })
    ).toMatchObject({ ok: false })
    expect(REPOSITORY).toBe('nplez1/orca')
  })

  // N3: `git fetch origin origin/main` fails with "couldn't find remote ref", so every enforced run refused.
  it('fetches the branch name, not the remote-tracking ref', () => {
    expect(fetchTarget({ base: 'origin/main' })).toBe('main')
    expect(fetchTarget({ base: 'origin/release/1.x' })).toBe('release/1.x')
    expect(fetchTarget({ base: 'main' })).toBe('main')
    expect(fetchTarget({ base: 'upstream/main', remote: 'upstream' })).toBe('main')
  })
})

// The verdict artifact: what parses, what refuses, and what a later commit is allowed to touch. The coverage
// cases run against real repositories, because "only the files and line ranges of MINOR/NIT findings" is a
// statement about hunks git computes — and about both sides of them.

import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  LOW_RISK,
  artifactPath,
  artifactProblem,
  carryPath,
  coveringArtifact,
  deltaCoveredBy,
  deltaSince,
  describeSpan,
  isAncestor,
  lowRiskRanges,
  parseArtifact,
  parseZeroContextSpans,
  readCarry,
  recordCarry,
  storeArtifact
} from '../../local/review-verdict-artifact.mjs'
import { REVIEWER } from '../../local/pr-body-claims.mjs'
import { tempGitRepo } from '../../local/sync/lib/temp-git-repo.mjs'

const repos = []

afterEach(() => {
  for (const repo of repos.splice(0)) {
    repo.remove()
  }
})

function repo(prefix = 'orca-verdict-') {
  const created = tempGitRepo(prefix)
  repos.push(created)
  return created
}

const gitOf = (created) => (args) => created.git(...args)
const commonDirOf = (created) => join(created.dir, '.git')

const HEAD = 'a'.repeat(40)
const finding = (overrides = {}) => ({
  id: 'f1',
  severity: 'MINOR',
  file: 'local/thing.mjs',
  line: 10,
  title: 'a nit',
  resolved: false,
  ...overrides
})
const artifact = (overrides = {}) => ({
  version: 1,
  head: HEAD,
  base: 'b'.repeat(40),
  reviewer: `${REVIEWER.provider}/${REVIEWER.alias}`,
  thinking: 'high',
  verdict: 'clean',
  findings: [],
  ...overrides
})

function lines(count, overrides = {}) {
  return Array.from({ length: count }, (_, index) => overrides[index + 1] ?? `line ${index + 1}`)
    .join('\n')
    .concat('\n')
}

describe('what an artifact may look like', () => {
  it('accepts the shape the reviewer writes, as text or as an object', () => {
    const parsed = parseArtifact(JSON.stringify(artifact({ findings: [finding()] })))
    expect(parsed.ok).toBe(true)
    expect(parsed.artifact.findings[0].severity).toBe('MINOR')
  })

  // Why each structural refusal exists: a half-parsed artifact is a merge nobody reviewed.
  it('refuses an artifact that cannot be read as one', () => {
    expect(parseArtifact('{').problem).toMatch(/not JSON/)
    expect(parseArtifact('[]').problem).toMatch(/not an object/)
    expect(parseArtifact(artifact({ version: 2 })).problem).toMatch(/version 2/)
    expect(parseArtifact(artifact({ head: 'abc' })).problem).toMatch(/full head SHA/)
    expect(parseArtifact(artifact({ verdict: 'approved' })).problem).toMatch(/verdict/)
    expect(parseArtifact(artifact({ findings: null })).problem).toMatch(/findings list/)
  })

  it('refuses a finding whose severity, resolved flag, file or range is missing', () => {
    expect(parseArtifact(artifact({ findings: [finding({ severity: 'MAJOR' })] })).problem).toMatch(
      /severity/
    )
    expect(
      parseArtifact(artifact({ findings: [finding({ resolved: undefined })] })).problem
    ).toMatch(/resolved flag/)
    expect(parseArtifact(artifact({ findings: [finding({ file: '' })] })).problem).toMatch(
      /no file/
    )
    expect(parseArtifact(artifact({ findings: [finding({ line: undefined })] })).problem).toMatch(
      /no line or range/
    )
    expect(
      parseArtifact(artifact({ findings: [finding({ severity: 'NIT', line: undefined })] })).problem
    ).toMatch(/no line or range/)
  })
})

describe('whether an artifact clears the merge', () => {
  it('clears a clean verdict with no blocking finding open', () => {
    expect(artifactProblem(artifact({ findings: [finding()] }))).toBeNull()
  })

  it('refuses a blocked verdict even with every finding resolved', () => {
    expect(artifactProblem(artifact({ verdict: 'blocked' }))).toMatch(/"blocked"/)
  })

  it('refuses an unresolved blocking finding and names it', () => {
    const open = finding({ id: 'f9', severity: 'SHOULD-FIX', resolved: false })
    expect(artifactProblem(artifact({ findings: [open] }))).toMatch(/unresolved blocking.*f9/)
  })

  it('refuses when there is no artifact at all', () => {
    expect(artifactProblem(null)).toBe('no verdict artifact')
  })

  // Why: `pr-body-claims.mjs` is the one place that decides who reviews, and an artifact from another model is
  // a review, not the review §6 names.
  it('refuses an artifact written by another reviewer or at another reasoning level', () => {
    expect(artifactProblem(artifact({ reviewer: 'claude/sonnet' }))).toMatch(/records the reviewer/)
    expect(artifactProblem(artifact({ thinking: 'low' }))).toMatch(/ran at "low"/)
    expect(artifactProblem(artifact({ reviewer: `${REVIEWER.name} 4` }))).toMatch(
      /records the reviewer/
    )
    expect(artifactProblem(artifact({ reviewer: REVIEWER.name }))).toBeNull()
  })
})

describe('storing by revision', () => {
  it('keys the file by the head it names', () => {
    const created = repo()
    const path = storeArtifact({ commonDir: commonDirOf(created), artifact: artifact() })
    expect(path).toBe(artifactPath(commonDirOf(created), HEAD))
  })

  // Why: a stored "blocked" is the round's own answer. Overwriting it with a clean artifact for the same head
  // would erase the block without anybody re-running the review.
  it('refuses to overwrite a blocked artifact with a clean one for the same head', () => {
    const created = repo()
    const commonDir = commonDirOf(created)
    storeArtifact({ commonDir, artifact: artifact({ verdict: 'blocked' }) })
    expect(() => storeArtifact({ commonDir, artifact: artifact({ verdict: 'clean' }) })).toThrow(
      /blocked artifact is already stored/
    )
  })
})

describe('reading zero-context hunks', () => {
  it('reports both sides of every hunk', () => {
    const patch = `diff --git a/x b/x
--- a/x
+++ b/x
@@ -9,2 +9,3 @@
 context
+added
+added
@@ -42 +43,0 @@
-removed
`
    const spans = parseZeroContextSpans(patch)
    expect(spans.hunks).toEqual([
      { old: { start: 9, end: 10 }, new: { start: 9, end: 11 }, oldAnchor: 9, newAnchor: 9 },
      { old: { start: 42, end: 42 }, new: null, oldAnchor: 42, newAnchor: 43 }
    ])
    expect(spans.old).toEqual({ start: 9, end: 42 })
    expect(spans.new).toEqual({ start: 9, end: 11 })
  })

  // Why: a binary, a mode change or a deletion has no hunk to place, and reading it as "nothing changed" is
  // how a change nobody reviewed gets covered.
  it('treats a patch with no hunk as the whole file', () => {
    const spans = parseZeroContextSpans('diff --git a/logo.png b/logo.png\nBinary files differ\n')
    expect(spans.hunks).toEqual([])
    expect(spans.old).toEqual({ start: 1, end: Number.MAX_SAFE_INTEGER })
    expect(spans.new).toEqual({ start: 1, end: Number.MAX_SAFE_INTEGER })
  })

  it('describes a span for a refusal message', () => {
    expect(describeSpan({ start: 5, end: 5 })).toBe('5')
    expect(describeSpan({ start: 5, end: 9 })).toBe('5-9')
    expect(describeSpan(null)).toBe('—')
  })
})

describe('what a commit after the verdict may touch', () => {
  const withMinors = artifact({
    findings: [
      finding({ id: 'm1', line: 10 }),
      finding({ id: 'n1', severity: 'NIT', file: 'docs/readme.md', line: 3 }),
      finding({ id: 'b1', severity: 'BLOCKER', file: 'src/x.ts', line: 5, resolved: true })
    ]
  })
  const deltaOf = (files) => ({ commits: [], files, mergeCommits: [] })
  const file = (name, old, next) => ({ file: name, old, new: next, hunks: [] })
  const hunk = (old, next, oldAnchor, newAnchor) => ({ old, new: next, oldAnchor, newAnchor })

  it('collects the low-risk findings only, with their spans', () => {
    expect(LOW_RISK.has('MINOR')).toBe(true)
    expect([...lowRiskRanges(withMinors).keys()].sort()).toEqual([
      'docs/readme.md',
      'local/thing.mjs'
    ])
  })

  it('covers a change that stays inside a MINOR finding on both sides', () => {
    const delta = deltaOf([file('local/thing.mjs', { start: 10, end: 10 }, { start: 10, end: 10 })])
    expect(deltaCoveredBy({ artifact: withMinors, delta })).toMatchObject({ covered: true })
  })

  // B1: the old side was ignored, so a 200-line deletion whose new-side span was one line read as covered.
  it('refuses a deletion bigger than the finding that covers it', () => {
    const delta = deltaOf([file('local/thing.mjs', { start: 10, end: 209 }, null)])
    const coverage = deltaCoveredBy({ artifact: withMinors, delta })
    expect(coverage.covered).toBe(false)
    expect(coverage.uncovered[0]).toMatchObject({ file: 'local/thing.mjs', old: '10-209' })
  })

  it('refuses a replacement that grows past the finding on the new side', () => {
    const delta = deltaOf([file('local/thing.mjs', { start: 10, end: 10 }, { start: 10, end: 40 })])
    expect(deltaCoveredBy({ artifact: withMinors, delta }).covered).toBe(false)
  })

  it('refuses another file, another line, and a resolved BLOCKER’s file', () => {
    for (const spare of [
      file('local/thing.mjs', { start: 20, end: 20 }, { start: 20, end: 20 }),
      file('src/x.ts', { start: 5, end: 5 }, { start: 5, end: 5 }),
      file('resources/logo.png', { start: 1, end: Number.MAX_SAFE_INTEGER }, null)
    ]) {
      expect(deltaCoveredBy({ artifact: withMinors, delta: deltaOf([spare]) }).covered).toBe(false)
    }
  })

  // Why a merge commit voids it: `git show` prints a combined diff, which omits every file identical to one
  // parent, so a resolution that takes the other side's whole file shows as nothing at all.
  it('refuses a delta that carries a merge commit', () => {
    const coverage = deltaCoveredBy({
      artifact: withMinors,
      delta: { commits: [], files: [], mergeCommits: ['c'.repeat(40)] }
    })
    expect(coverage.covered).toBe(false)
    expect(coverage.reason).toMatch(/merge commit/)
  })

  it('refuses a delta that could not be compared', () => {
    expect(deltaCoveredBy({ artifact: withMinors, delta: null })).toMatchObject({
      covered: false,
      reason: expect.stringMatching(/could not be compared/)
    })
  })

  // The S2 shape: the anchors have to come from the parser, not from a hand-built fixture, or the check they
  // feed never runs on real input.
  it('judges a real parsed insertion by its anchor line', () => {
    const parsed = parseZeroContextSpans('--- a/x\n+++ b/x\n@@ -12,0 +13 @@\n+added\n')
    const delta = {
      commits: [],
      mergeCommits: [],
      files: [{ file: 'local/thing.mjs', ...parsed }]
    }
    expect(parsed.hunks[0]).toMatchObject({ old: null, oldAnchor: 12, newAnchor: 13 })
    expect(deltaCoveredBy({ artifact: withMinors, delta }).covered).toBe(false)
    expect(
      deltaCoveredBy({ artifact: artifact({ findings: [finding({ range: [10, 20] })] }), delta })
        .covered
    ).toBe(true)
  })

  it('refuses a pure insertion that sits outside the finding, beside a covered deletion', () => {
    const delta = deltaOf([
      {
        file: 'local/thing.mjs',
        old: { start: 10, end: 19 },
        new: { start: 20, end: 20 },
        hunks: [
          hunk({ start: 10, end: 19 }, null, 10, 9),
          // An insertion after reviewed line 29: no old lines at all, and its anchor is what is checked.
          hunk(null, { start: 20, end: 20 }, 29, 20)
        ]
      }
    ])
    expect(deltaCoveredBy({ artifact: withMinors, delta }).covered).toBe(false)
  })

  it('covers two separate fixes to two MINORs in one file, per hunk', () => {
    const twoMinors = artifact({
      findings: [finding({ id: 'a', line: 10 }), finding({ id: 'b', line: 40 })]
    })
    const delta = deltaOf([
      {
        file: 'local/thing.mjs',
        old: { start: 10, end: 40 },
        new: { start: 10, end: 40 },
        hunks: [
          hunk({ start: 10, end: 10 }, { start: 10, end: 10 }, 10, 10),
          hunk({ start: 40, end: 40 }, { start: 40, end: 40 }, 40, 40)
        ]
      }
    ])
    expect(deltaCoveredBy({ artifact: twoMinors, delta }).covered).toBe(true)
  })
})

describe('the delta between two revisions', () => {
  it('is cumulative, in the reviewed revision’s coordinates', () => {
    const created = repo()
    const reviewed = created.commit('branch', { 'local/thing.mjs': lines(12) })
    const first = created.commit('fix a', { 'local/thing.mjs': lines(12, { 5: 'first' }) })
    const second = created.commit('fix b', {
      'local/thing.mjs': lines(13, { 5: 'first', 6: 'extra' })
    })
    const delta = deltaSince({ from: reviewed, to: second, gitRun: gitOf(created) })
    expect(delta.commits.map((commit) => commit.sha)).toEqual([second, first])
    // One file, one span: two commits that each touched line 5-6 are one cumulative change, not two
    // per-commit changes in coordinates a finding never named. Why the span is asserted by its ends rather
    // than line by line: git groups neighbouring lines into one hunk, and which grouping it picks is not the
    // property being tested — the cumulative single entry is.
    expect(delta.files).toHaveLength(1)
    expect(delta.files[0].file).toBe('local/thing.mjs')
    expect(delta.files[0].old.start).toBe(5)
    expect(delta.files[0].new.start).toBe(5)
    expect(delta.files[0].new.end).toBeGreaterThanOrEqual(6)
    expect(delta.mergeCommits).toEqual([])
  })

  it('names the merge commit a range carries', () => {
    const created = repo()
    const base = created.commit('base', { 'a.txt': 'a\n' })
    created.git('checkout', '-q', '-b', 'side')
    created.commit('side', { 'b.txt': 'b\n' })
    created.git('checkout', '-q', 'main')
    created.commit('main', { 'c.txt': 'c\n' })
    created.git('merge', '--no-ff', '-m', 'merge side', 'side')
    const delta = deltaSince({
      from: base,
      to: created.git('rev-parse', 'HEAD'),
      gitRun: gitOf(created)
    })
    expect(delta.mergeCommits).toHaveLength(1)
  })
})

describe('the artifact that governs a head', () => {
  it('is the head’s own artifact, with no delta', () => {
    const created = repo()
    const head = created.commit('base', { 'local/thing.mjs': lines(12) })
    storeArtifact({ commonDir: commonDirOf(created), artifact: artifact({ head }) })
    expect(
      coveringArtifact({ commonDir: commonDirOf(created), head, gitRun: gitOf(created) })
    ).toMatchObject({ covered: true, delta: [], carried: false })
  })

  // The case §6 exists for: a MINOR is fixed after the review, and re-reviewing the branch would cost more
  // than the fix did.
  it('covers a later commit that only fixes a MINOR inside its range', () => {
    const created = repo()
    const reviewed = created.commit('branch', { 'local/thing.mjs': lines(12) })
    const head = created.commit('fix the minor', { 'local/thing.mjs': lines(12, { 5: 'fixed' }) })
    const found = coveringArtifact({
      commonDir: commonDirOf(created),
      head,
      gitRun: gitOf(created),
      artifacts: [artifact({ head: reviewed, findings: [finding({ line: 5, resolved: true })] })]
    })
    expect(found.covered).toBe(true)
    expect(found.delta).toHaveLength(1)
  })

  it('voids the verdict for a commit that touches a file no finding named, and names it', () => {
    const created = repo()
    const reviewed = created.commit('branch', {
      'local/thing.mjs': lines(12),
      'src/other.ts': 'a\n'
    })
    const head = created.commit('unrelated', { 'src/other.ts': 'b\n' })
    const found = coveringArtifact({
      commonDir: commonDirOf(created),
      head,
      gitRun: gitOf(created),
      artifacts: [artifact({ head: reviewed, findings: [finding({ line: 5 })] })]
    })
    expect(found.covered).toBe(false)
    expect(found.uncovered).toEqual([expect.objectContaining({ file: 'src/other.ts' })])
    expect(found.artifact.head).toBe(reviewed)
  })

  // B3: `git log from..to` is empty when the head is BEHIND the reviewed revision, and an empty delta reads
  // as "nothing changed" — so a stacked branch's parent was covered by its child's artifact.
  it('refuses a head the reviewed revision does not descend from', () => {
    const created = repo()
    const parent = created.commit('parent', { 'a.txt': 'a\n' })
    created.git('checkout', '-q', '-b', 'child')
    const child = created.commit('child', { 'b.txt': 'b\n' })
    expect(isAncestor(gitOf(created), child, parent)).toBe(false)
    const found = coveringArtifact({
      commonDir: commonDirOf(created),
      head: parent,
      gitRun: gitOf(created),
      artifacts: [artifact({ head: child })]
    })
    expect(found.covered).toBe(false)
    expect(found.artifact).toBeNull()
  })

  // B4: falling back past the nearest ancestor let a newer blocked round be bypassed by an older clean one.
  it('stops at the nearest reviewed ancestor, so a blocked round is not skipped', () => {
    const created = repo()
    const older = created.commit('branch', { 'local/thing.mjs': lines(12) })
    const blocked = created.commit('fix a', { 'local/thing.mjs': lines(12, { 7: 'v2' }) })
    const head = created.commit('fix b', { 'local/thing.mjs': lines(12, { 7: 'v3' }) })
    const found = coveringArtifact({
      commonDir: commonDirOf(created),
      head,
      gitRun: gitOf(created),
      artifacts: [
        artifact({
          head: blocked,
          verdict: 'blocked',
          findings: [finding({ severity: 'MINOR', line: 5 })]
        }),
        artifact({ head: older, findings: [finding({ line: 7 })] })
      ]
    })
    expect(found.artifact.head).toBe(blocked)
    expect(found.covered).toBe(false)
  })

  // N2: consulting the carry first let a recorded seam outrank a block recorded later for that same head.
  it('prefers a review of the head itself over a carry onto that head', () => {
    const created = repo()
    const commonDir = commonDirOf(created)
    const reviewed = created.commit('branch', { 'a.txt': 'a\n' })
    const head = created.commit('reviewed again', { 'b.txt': 'b\n' })
    storeArtifact({ commonDir, artifact: artifact({ head: reviewed }) })
    recordCarry({ commonDir, from: reviewed, to: head, seam: 'kept' })
    storeArtifact({ commonDir, artifact: artifact({ head, verdict: 'blocked' }) })
    const found = coveringArtifact({ commonDir, head, gitRun: gitOf(created) })
    expect(found.artifact.verdict).toBe('blocked')
    expect(found.carried).toBe(false)
  })

  // N7: a tie in commit time used to decide "nearest", so an older clean artifact could precede a blocked one.
  it('refuses to guess the nearest review when two reviewed heads are unrelated by ancestry', () => {
    const created = repo()
    const root = created.commit('root', { 'a.txt': 'a\n' })
    created.git('checkout', '-q', '-b', 'one')
    const one = created.commit('one', { 'b.txt': 'b\n' })
    created.git('checkout', '-q', 'main')
    created.git('checkout', '-q', '-b', 'two')
    const two = created.commit('two', { 'c.txt': 'c\n' })
    created.git('merge', '--no-ff', '-m', 'join', 'one')
    const head = created.git('rev-parse', 'HEAD')
    const found = coveringArtifact({
      commonDir: commonDirOf(created),
      head,
      gitRun: gitOf(created),
      artifacts: [artifact({ head: one }), artifact({ head: two }), artifact({ head: root })]
    })
    expect(found.covered).toBe(false)
    expect(found.reason).toMatch(/no order/)
  })

  it('honours a carry recorded by an unchanged rebase, and nothing else', () => {
    const created = repo()
    const commonDir = commonDirOf(created)
    const reviewed = created.commit('branch', { 'local/thing.mjs': lines(12) })
    const rebased = created.commit('rebased', { 'local/thing.mjs': lines(12, { 1: 'rebased' }) })
    storeArtifact({ commonDir, artifact: artifact({ head: reviewed }) })
    expect(coveringArtifact({ commonDir, head: rebased, gitRun: gitOf(created) }).covered).toBe(
      false
    )

    recordCarry({ commonDir, from: reviewed, to: rebased, seam: 'range-diff: no difference' })
    expect(readCarry(commonDir)[rebased]).toMatchObject({ from: reviewed })
    expect(carryPath(commonDir)).toContain('orca-review-verdicts')
    expect(coveringArtifact({ commonDir, head: rebased, gitRun: gitOf(created) })).toMatchObject({
      covered: true,
      carried: true
    })
  })
})

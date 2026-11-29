// The verdict artifact: what parses, what refuses, and what a later commit is allowed to touch.
// The coverage cases run against a real repository, because "only the files and line ranges of MINOR/NIT
// findings" is a statement about hunks git computes.

import { afterEach, describe, expect, it } from 'vitest'
import { join } from 'node:path'
import {
  LOW_RISK,
  artifactPath,
  artifactProblem,
  coveringArtifact,
  deltaCoveredBy,
  lowRiskRanges,
  parseArtifact,
  parseZeroContextHunks,
  storeArtifact
} from '../../local/review-verdict-artifact.mjs'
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
  reviewer: 'claude/opus',
  thinking: 'high',
  verdict: 'clean',
  findings: [],
  ...overrides
})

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
    // A NIT carries the same requirement: it is one of the two severities a fix may touch.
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
})

describe('reading zero-context hunks', () => {
  const patch = `diff --git a/local/a.mjs b/local/a.mjs
--- a/local/a.mjs
+++ b/local/a.mjs
@@ -9,2 +9,3 @@
 context
+added
+added
@@ -41 +40,0 @@
-removed
diff --git a/resources/logo.png b/resources/logo.png
index 111..222 100644
Binary files a/resources/logo.png and b/resources/logo.png differ
`

  it('reports the changed spans on the new side', () => {
    const hunks = parseZeroContextHunks(patch)
    expect(hunks).toEqual([
      { file: 'local/a.mjs', start: 9, end: 11 },
      // A pure deletion sits after the new-side line the header names.
      { file: 'local/a.mjs', start: 41, end: 41 },
      // A binary carries no hunk, so it becomes a whole-file span rather than nothing at all.
      { file: 'resources/logo.png', start: 1, end: Number.MAX_SAFE_INTEGER }
    ])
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

  it('collects the low-risk findings only, with their spans', () => {
    expect(LOW_RISK.has('MINOR')).toBe(true)
    expect([...lowRiskRanges(withMinors).keys()].sort()).toEqual([
      'docs/readme.md',
      'local/thing.mjs'
    ])
  })

  it('covers a commit that touches a MINOR finding inside its range', () => {
    const commits = [
      {
        sha: 'c1',
        subject: 'fix the minor',
        hunks: [{ file: 'local/thing.mjs', start: 10, end: 10 }]
      }
    ]
    expect(deltaCoveredBy({ artifact: withMinors, commits })).toMatchObject({ covered: true })
  })

  it('voids the verdict for another line in the same file, another file, or a resolved BLOCKER', () => {
    for (const hunk of [
      { file: 'local/thing.mjs', start: 20, end: 20 },
      { file: 'src/x.ts', start: 5, end: 5 },
      { file: 'resources/logo.png', start: 1, end: Number.MAX_SAFE_INTEGER }
    ]) {
      const coverage = deltaCoveredBy({
        artifact: withMinors,
        commits: [{ sha: 'c2', subject: 'more', hunks: [hunk] }]
      })
      expect(coverage.covered).toBe(false)
      expect(coverage.uncovered[0]).toMatchObject({ sha: 'c2', file: hunk.file })
    }
  })
})

describe('the artifact that governs a head', () => {
  const gitRun = (created) => (args) => created.git(...args)

  it('is the head’s own artifact, with no delta', () => {
    const created = repo()
    const head = created.commit('base', { 'local/thing.mjs': 'one\ntwo\n' })
    const stored = storeArtifact({
      commonDir: join(created.dir, '.git'),
      artifact: artifact({ head })
    })
    expect(stored).toBe(artifactPath(join(created.dir, '.git'), head))
    expect(coveringArtifact({ commonDir: join(created.dir, '.git'), head })).toMatchObject({
      covered: true,
      delta: []
    })
  })

  // The case §6 exists for: a MINOR is fixed after the review, and re-reviewing the whole branch would cost
  // more than the fix did.
  it('covers a later commit that only fixes a MINOR inside its range', () => {
    const created = repo()
    const base = created.commit('base', { 'local/thing.mjs': lines(12) })
    const reviewed = artifact({
      head: base,
      findings: [finding({ line: 5, resolved: true })]
    })
    const head = created.commit('fix the minor', { 'local/thing.mjs': lines(12, { 5: 'fixed' }) })
    const found = coveringArtifact({
      commonDir: join(created.dir, '.git'),
      head,
      gitRun: gitRun(created),
      artifacts: [reviewed]
    })
    expect(found.covered).toBe(true)
    expect(found.delta).toHaveLength(1)
  })

  it('voids the verdict for a commit that touches a file no finding named', () => {
    const created = repo()
    const base = created.commit('base', { 'local/thing.mjs': lines(12), 'src/other.ts': 'a\n' })
    const reviewed = artifact({ head: base, findings: [finding({ line: 5 })] })
    const head = created.commit('unrelated', { 'src/other.ts': 'b\n' })
    const found = coveringArtifact({
      commonDir: join(created.dir, '.git'),
      head,
      gitRun: gitRun(created),
      artifacts: [reviewed]
    })
    expect(found.covered).toBe(false)
    // Why the evidence: the refusal has to name the commit that voided the verdict.
    expect(found.uncovered).toEqual([expect.objectContaining({ file: 'src/other.ts', lines: '1' })])
    expect(found.artifact.head).toBe(base)
  })

  it('finds no artifact when none was stored', () => {
    const created = repo()
    const head = created.commit('base', { 'a.txt': 'a\n' })
    expect(
      coveringArtifact({ commonDir: join(created.dir, '.git'), head, artifacts: [] }).artifact
    ).toBeNull()
  })
})

function lines(count, overrides = {}) {
  return Array.from({ length: count }, (_, index) => overrides[index + 1] ?? `line ${index + 1}`)
    .join('\n')
    .concat('\n')
}

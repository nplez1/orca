// The disposition override and the two values a merge must read from the base. Real git for the base read:
// "from the base, never the branch" is a claim about a revision, and a stubbed git would prove nothing.

import { execFileSync } from 'node:child_process'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ALLOWLIST_PATH,
  REVIEWER_MODULE,
  baseGateInputs,
  evaluateGuarded,
  guardedPathsIn,
  guardedReason,
  reviewerChange,
  reviewerIdentity
} from '../../local/guarded-paths.mjs'
import { tempGitRepo } from '../../local/sync/lib/temp-git-repo.mjs'

const repos = []

afterEach(() => {
  for (const repo of repos.splice(0)) {
    repo.remove()
  }
})

function repo(prefix = 'orca-guarded-') {
  const created = tempGitRepo(prefix)
  repos.push(created)
  return created
}

/** `git show` as `baseGateInputs` expects it: with the repository the caller means. */
const rawIn = (dir) => (command, args) =>
  execFileSync(command, args, {
    cwd: dir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    maxBuffer: 16 * 1024 * 1024
  })

describe('which paths a merge may not merge by itself', () => {
  it('names every guarded prefix, and the two files inside them that have their own reason', () => {
    expect(guardedReason('local/sync/run.mjs')).toMatch(/fork tooling/)
    expect(guardedReason('.github/workflows/fork-pr-gates.yml')).toMatch(/CI/)
    expect(guardedReason('config/vitest.config.ts')).toMatch(/config\//)
    expect(guardedReason('AGENTS.md')).toMatch(/review and gate rules/)
    expect(guardedReason(ALLOWLIST_PATH)).toMatch(/allowlist/)
    expect(guardedReason(REVIEWER_MODULE)).toMatch(/reviewer/)
  })

  it('leaves ordinary source, docs and tests alone', () => {
    for (const path of ['src/main/git/service.ts', 'tests/tools/x.test.mjs', 'docs/readme.md']) {
      expect(guardedReason(path)).toBeNull()
    }
    expect(guardedReason('')).toBeNull()
    expect(guardedReason(undefined)).toBeNull()
  })

  it('reports each guarded path once, with its reason', () => {
    const guarded = guardedPathsIn(['src/a.ts', 'config/b.json', 'config/c.json', 'AGENTS.md'])
    expect(guarded.map((entry) => entry.path)).toEqual([
      'config/b.json',
      'config/c.json',
      'AGENTS.md'
    ])
  })
})

describe('REVIEWER, read as the object literal it is', () => {
  const source = `export const REVIEWER = {
  provider: 'claude',
  alias: 'opus',
  name: 'Opus 5.5',
  thinking: 'high'
}
export const OTHER = 1
`

  it('extracts the literal without the rest of the module', () => {
    const identity = reviewerIdentity(source)
    expect(identity).toContain('Opus 5.5')
    expect(identity).not.toContain('OTHER')
  })

  it('is unchanged by a reworded comment inside the literal', () => {
    const commented = source.replace(
      "  provider: 'claude',",
      "  // why: the CLI backend\n  provider: 'claude', /* the backend */"
    )
    expect(reviewerIdentity(commented)).toBe(reviewerIdentity(source))
    expect(reviewerChange(source, commented)).toMatchObject({ changed: false, readable: true })
  })

  it('is changed by an edit to a value', () => {
    const swapped = source.replace("alias: 'opus'", "alias: 'sonnet'")
    expect(reviewerChange(source, swapped).changed).toBe(true)
  })

  it('counts an unreadable base as changed, because a swap cannot be ruled out', () => {
    expect(reviewerIdentity('export const REVIEWER = 1')).toBeNull()
    expect(reviewerChange(null, source)).toMatchObject({ changed: true, readable: false })
  })
})

describe('the disposition a diff forces', () => {
  const quiet = { changedPaths: ['src/main/git/service.ts'], reviewer: { changed: false } }

  it('says nothing when the diff leaves the gate alone', () => {
    expect(evaluateGuarded(quiet)).toMatchObject({ disposition: null, forced: [], problems: [] })
  })

  it('forces pr-only for a guarded path, naming it', () => {
    const evaluation = evaluateGuarded({
      ...quiet,
      changedPaths: ['src/a.ts', 'config/.bun-version']
    })
    expect(evaluation.disposition).toBe('pr-only')
    expect(evaluation.forced).toEqual([
      { path: 'config/.bun-version', reason: expect.stringContaining('config/') }
    ])
  })

  it('forces pr-only for a reviewer swap even when no path rule would catch it', () => {
    const evaluation = evaluateGuarded({
      changedPaths: ['src/a.ts'],
      reviewer: { changed: true, readable: true }
    })
    expect(evaluation.disposition).toBe('pr-only')
    expect(evaluation.forced[0].path).toBe(REVIEWER_MODULE)
  })

  // Why: an unreadable diff and a diff that touches nothing guarded must not both read as the second.
  it('treats missing diff evidence as a problem, not as a clean sweep', () => {
    const evaluation = evaluateGuarded({ changedPaths: [], reviewer: { changed: false } })
    expect(evaluation.disposition).toBeNull()
    expect(evaluation.problems).toEqual([expect.stringContaining('no changed-path evidence')])
  })
})

describe('reading the allowlist and the gate inputs at the base', () => {
  it('answers with the base value while the branch carries another', () => {
    const created = repo()
    const branchAllowlist = '{"entries":[{"file":"src/x.test.ts"}]}\n'
    created.write({
      [ALLOWLIST_PATH]: '{"entries":[]}\n',
      'package.json': '{}\n',
      'config/.bun-version': '1.4.3\n'
    })
    const base = created.commit('base', {})
    created.write({ [ALLOWLIST_PATH]: branchAllowlist })
    const head = created.commit('widen the allowlist', {})

    const inputs = baseGateInputs({ base, gitRaw: rawIn(created.dir) })
    expect(inputs.problems).toEqual([])
    expect(inputs.allowlistText).not.toBe(branchAllowlist)
    expect(inputs.allowlistText).toBe('{"entries":[]}\n')
    expect(inputs.gateInputs).toMatch(/^[0-9a-f]{12}$/)
    expect(head).not.toBe(base)
  })

  it('refuses when no base is given, or the base has no allowlist', () => {
    expect(baseGateInputs({}).problems).toEqual([expect.stringContaining('no base revision')])
    const created = repo()
    created.write({ 'src/a.ts': 'x\n' })
    const base = created.commit('no allowlist here', {})
    expect(baseGateInputs({ base, gitRaw: rawIn(created.dir) }).problems).toEqual([
      expect.stringContaining('cannot read')
    ])
  })
})

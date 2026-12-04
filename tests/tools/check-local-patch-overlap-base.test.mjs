// The half of the local-patch rule that only a pull request's base can decide: a branch cut from the
// fork line inherits the patches its base carries, and one based anywhere else inherits none of them,
// so the same overlap is an ordinary edit there and the leak here. `check-local-patch-overlap.test.mjs`
// holds the rest of the check; this file holds the base split, the upstream search and the resolved
// fork line.
import { describe, expect, it } from 'vitest'
import {
  SEARCH_PAGE_LIMIT,
  describeVerdict,
  forkLineRef,
  judgeOverlap,
  parseLocalPatchLog,
  readOpenPulls,
  readUpstreamPulls,
  resolveLineRef
} from '../../local/check-local-patch-overlap.mjs'
import {
  BASE,
  FORK_BASE,
  LINE_SHA,
  PATCH_LOG,
  SHA_A,
  SHA_B,
  file,
  fakeGh,
  pull
} from './local-patch-overlap-fixtures.mjs'

describe('the rule splits on the pull request base', () => {
  const foreign = (over = {}) =>
    pull({
      repo: 'stablyai/orca',
      baseRefName: 'main',
      files: [file('src/main/ipc/runtime.ts')],
      ...over
    })
  const neverConsulted = () => {
    throw new Error('pendingFor must not be asked about a base that carries no patch')
  }

  it('is a finding on an upstream-bound base even when the fork line would carry the patch', () => {
    const verdict = judgeOverlap({
      patches: parseLocalPatchLog(PATCH_LOG),
      forkBase: FORK_BASE,
      pulls: [foreign()],
      pendingFor: neverConsulted
    })

    expect(verdict.findings).toHaveLength(1)
    expect(verdict.findings[0]).toMatchObject({
      number: 600,
      basis: 'foreign-base',
      base: 'stablyai/orca#main',
      forkLine: 'nplez1/orca#main'
    })
    expect(verdict.findings[0].files[0].patches.map((entry) => entry.sha)).toEqual([SHA_A, SHA_B])
    expect(verdict.carried).toEqual([])
  })

  it('treats a fork pull request based on another branch the same way', () => {
    const verdict = judgeOverlap({
      patches: parseLocalPatchLog(PATCH_LOG),
      forkBase: FORK_BASE,
      pulls: [pull({ baseRefName: 'nplez1/topic', files: [file('local/lib/loop-acts.mjs')] })],
      pendingFor: neverConsulted
    })

    expect(verdict.findings[0]).toMatchObject({
      basis: 'stacked-base',
      base: 'nplez1/orca#nplez1/topic'
    })
  })

  it('says which base made it a finding, so the two rules read apart', () => {
    const text = describeVerdict({
      line: 'refs/remotes/origin/main',
      lineSha: LINE_SHA,
      ...judgeOverlap({
        patches: parseLocalPatchLog(PATCH_LOG),
        forkBase: FORK_BASE,
        pulls: [foreign()],
        pendingFor: neverConsulted
      })
    })

    expect(text).toContain('based on stablyai/orca#main')
    expect(text).toContain('that base is not the fork line, so it carries none of those patches')
    expect(text).toContain('open the PR against the fork instead')
    // The fork-line remedy is not offered here: there is no patch on this base to rebase onto.
    expect(text).not.toContain('landed after the branch was cut')
  })

  it('says in the pass line how many pull requests were judged off another base', () => {
    const text = describeVerdict({
      line: 'refs/remotes/origin/main',
      lineSha: LINE_SHA,
      ...judgeOverlap({
        patches: parseLocalPatchLog(PATCH_LOG),
        forkBase: FORK_BASE,
        pulls: [foreign({ files: [file('src/elsewhere.ts')] })],
        pendingFor: neverConsulted
      })
    })

    expect(text).toContain('pass')
    expect(text).toContain('1 based elsewhere, where any overlap fails')
  })

  it('refuses to judge without the fork base, because nothing could tell the rules apart', () => {
    expect(() =>
      judgeOverlap({
        patches: parseLocalPatchLog(PATCH_LOG),
        pulls: [pull({ files: [file('src/main/ipc/runtime.ts')] })],
        pendingFor: () => ({ base: BASE, pending: new Set() })
      })
    ).toThrow(/needs the fork base/)
  })
})

describe('readUpstreamPulls', () => {
  const upstreamPull = {
    number: 700,
    baseRefName: 'main',
    headRefName: 'nplez1/topic',
    headRepositoryOwner: { login: 'nplez1' },
    headRefOid: 'abc',
    changedFiles: 1,
    files: [file('src/main/ipc/runtime.ts')]
  }

  it('answers nothing when no open upstream pull request has a fork head', () => {
    expect(readUpstreamPulls({ root: '/fixture', runGh: fakeGh() })).toEqual([])
  })

  it('reads a fork-headed upstream pull request with its base and files', () => {
    const pulls = readUpstreamPulls({
      root: '/fixture',
      runGh: fakeGh({ upstream: { items: [700], pull: upstreamPull } })
    })

    expect(pulls).toEqual([
      {
        number: 700,
        repo: 'stablyai/orca',
        baseRefName: 'main',
        headRefName: 'nplez1/topic',
        headRefOid: 'abc',
        files: ['src/main/ipc/runtime.ts']
      }
    ])
  })

  it('refuses a result set larger than one search page rather than reading part of it', () => {
    const items = Array.from({ length: SEARCH_PAGE_LIMIT }, (_, index) => index + 1)

    expect(() =>
      readUpstreamPulls({
        root: '/fixture',
        runGh: fakeGh({ upstream: { items, total: SEARCH_PAGE_LIMIT + 1 } })
      })
    ).toThrow(/more than the 100/)
  })

  it('refuses when the search count and the items it listed disagree', () => {
    expect(() =>
      readUpstreamPulls({ root: '/fixture', runGh: fakeGh({ upstream: { items: [1], total: 2 } }) })
    ).toThrow(/the two disagree/)
  })

  it('drops a search hit whose head repository is not this fork', () => {
    const pulls = readUpstreamPulls({
      root: '/fixture',
      runGh: fakeGh({
        upstream: {
          items: [700],
          pull: { ...upstreamPull, headRepositoryOwner: { login: 'someone-else' } }
        }
      })
    })

    expect(pulls).toEqual([])
  })

  it('refuses a search GitHub reported as incomplete, whose count would match its partial items', () => {
    expect(() =>
      readUpstreamPulls({
        root: '/fixture',
        runGh: fakeGh({ upstream: { items: [1], incomplete: true } })
      })
    ).toThrow(/incomplete results/)
  })
})

describe('an unreadable base', () => {
  it('refuses a pull request with no base branch rather than classifying it', () => {
    expect(() =>
      readOpenPulls({
        root: '/fixture',
        runGh: fakeGh({ pulls: [{ number: 9, baseRefName: '', changedFiles: 0, files: [] }] })
      })
    ).toThrow(/no base branch/)
  })
})

describe('the fork line is resolved, not hard-coded', () => {
  it('follows origin/HEAD when the remote records a different default branch', () => {
    const runGit = (args) => {
      if (args[0] === 'symbolic-ref') {
        return 'refs/remotes/origin/trunk\n'
      }
      if (args[0] === 'rev-parse') {
        return `${LINE_SHA}\n`
      }
      throw new Error(`unexpected git call: ${args.join(' ')}`)
    }

    expect(forkLineRef(runGit)).toBe('refs/remotes/origin/trunk')
    expect(resolveLineRef(runGit)).toBe('refs/remotes/origin/trunk')
  })

  it('falls back to the listed refs when the clone has no origin/HEAD', () => {
    const runGit = (args) => {
      if (args[0] === 'symbolic-ref') {
        throw Object.assign(new Error('no such ref'), { status: 1 })
      }
      return `${LINE_SHA}\n`
    }

    expect(forkLineRef(runGit)).toBe('refs/remotes/origin/main')
  })
})

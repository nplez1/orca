import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  PULL_LIST_LIMIT,
  branchNameFor,
  changedPaths,
  describeVerdict,
  judgeOverlap,
  main,
  parseLocalPatchLog,
  readLocalPatches,
  readOpenPulls
} from '../../local/check-local-patch-overlap.mjs'

const SHA_A = '4fc4ac18cb9a1b2c3d4e5f60718293a4b5c6d7e8'
const SHA_B = 'cfa65f6c6430a1b2c3d4e5f60718293a4b5c6d7e'
const SHA_DOCS = '2badaa2e1770a1b2c3d4e5f60718293a4b5c6d7e'
const SHA_C = '43df32543770a1b2c3d4e5f60718293a4b5c6d7e'
const LINE_SHA = 'bbd9146413ece308ae0cc808e57d104c534d4721'
const BASE = '81b3c26f07318b4c6350c6b7e5c55bc64da1f50b'

/** `git log --format=<RECORD>%H<FIELD>%s --name-only` output for one commit, blank line and all. */
const record = (sha, subject, files) =>
  `\x1e${sha}\x1f${subject}\n\n${files.map((file) => `${file}\n`).join('')}`

const PATCH_LOG = [
  record(SHA_A, 'local(merge): land the merge through the API, approved by the App (#524)', [
    'local/lib/loop-acts.mjs',
    'src/main/ipc/runtime.ts'
  ]),
  record(SHA_B, 'local(webhooks): the local gh-events switch works (#520)', [
    'src/main/ipc/runtime.ts',
    'src/main/github/webhooks/handler.ts'
  ])
].join('')

/** A commit git's `--grep` matches on a *body* line, which the subject prefix must then drop. */
const BODY_MATCH_LOG = `${PATCH_LOG}${record(SHA_DOCS, 'docs(fork): the np.30 release notes', [
  'docs/release-notes.md'
])}`

const pull = (over = {}) => ({
  number: 600,
  headRefName: 'nplez1/x',
  headRefOid: 'abc',
  files: [],
  ...over
})
const file = (path) => ({ path })

/** A scratch directory holding the fixture patch list and the fixture `gh` answer. */
function fixtures({ log = PATCH_LOG, pulls = [] } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'orca-patch-overlap-'))
  const patchList = path.join(dir, 'local-patches.txt')
  const ghAnswer = path.join(dir, 'open-pulls.json')
  writeFileSync(patchList, log)
  writeFileSync(ghAnswer, JSON.stringify(pulls))
  return {
    dir,
    patchList,
    ghAnswer,
    readPulls: () => readFileSync(ghAnswer, 'utf8'),
    remove: () => rmSync(dir, { recursive: true, force: true })
  }
}

/** Injected git: real `readLocalPatches`/`createPendingResolver` logic over fixture answers. */
function fakeGit({
  log = PATCH_LOG,
  shallow = false,
  head = 'abc',
  base = BASE,
  ancestors = [],
  fetchFails = false
} = {}) {
  const calls = []
  const run = (rawArgs) => {
    calls.push(rawArgs)
    const args = rawArgs[0] === '-c' ? rawArgs.slice(2) : rawArgs
    if (args[0] === 'rev-parse') {
      if (args.includes('--is-shallow-repository')) {
        return shallow ? 'true\n' : 'false\n'
      }
      return `${LINE_SHA}\n`
    }
    if (args[0] === 'fetch') {
      if (fetchFails) {
        throw Object.assign(new Error('could not read from remote repository'), { status: 128 })
      }
      return ''
    }
    if (args[0] === 'log') {
      return log
    }
    if (args[0] === 'cat-file') {
      const revision = String(args[2]).replace('^{commit}', '')
      if (revision === head) {
        return ''
      }
      throw Object.assign(new Error(`no such commit ${revision}`), { status: 128 })
    }
    if (args[0] === 'merge-base' && args[1] === '--is-ancestor') {
      const [patchSha, of] = [args[2], args[3]]
      if (ancestors.some(([sha, target]) => sha === patchSha && target === of)) {
        return ''
      }
      throw Object.assign(new Error('not an ancestor'), { status: 1 })
    }
    if (args[0] === 'merge-base') {
      return `${base}\n`
    }
    throw new Error(`unexpected git call: ${rawArgs.join(' ')}`)
  }
  run.calls = calls
  return run
}

function fakeGh({ pulls = [], files = () => '', apiBase = BASE } = {}) {
  return (args) => {
    if (args[0] === 'api' && String(args[2] ?? '').endsWith('/files?per_page=100')) {
      return files(Number(/\/pulls\/(\d+)\//.exec(args[2])?.[1]))
    }
    if (args[0] === 'api') {
      return JSON.stringify({ merge_base_commit: { sha: apiBase } })
    }
    if (args[0] === 'pr' && args[1] === 'list') {
      return JSON.stringify(pulls)
    }
    throw new Error(`unexpected gh call: ${args.join(' ')}`)
  }
}

/** `{ code, out, err }` from the real `main`, driven by the fixture directory. */
function runCli(fixture, { argv = ['--json'], runGit, runGh, ...rest } = {}) {
  const out = []
  const err = []
  const code = main(argv, {
    root: fixture.dir,
    repo: 'nplez1/orca',
    runGit: runGit ?? fakeGit({ log: readFileSync(fixture.patchList, 'utf8') }),
    runGh: runGh ?? fakeGh({ pulls: JSON.parse(fixture.readPulls()) }),
    log: (line) => out.push(line),
    error: (line) => err.push(line),
    ...rest
  })
  return { code, out: out.join('\n'), err: err.join('\n') }
}

describe('parseLocalPatchLog', () => {
  it('reads each commit as a patch with its area and every file it touched', () => {
    const patches = parseLocalPatchLog(PATCH_LOG)

    expect(patches).toHaveLength(2)
    expect(patches[0]).toMatchObject({
      sha: SHA_A,
      area: 'merge',
      files: ['local/lib/loop-acts.mjs', 'src/main/ipc/runtime.ts']
    })
  })

  it('refuses a record whose header it cannot read, because that patch would own no files', () => {
    expect(() => parseLocalPatchLog('\x1enot-a-sha\x1fa subject\n\nsrc/a.ts\n')).toThrow(
      /unparseable local-patch record/
    )
  })
})

describe('readLocalPatches', () => {
  it('drops a commit git matched on a body line, which is not the prefix the rule is about', () => {
    const series = readLocalPatches({ root: '/fixture', runGit: fakeGit({ log: BODY_MATCH_LOG }) })

    expect(series.patches.map((entry) => entry.subject)).not.toContainEqual(
      expect.stringContaining('docs(fork)')
    )
    expect(series).toMatchObject({ ref: 'refs/remotes/origin/main', sha: LINE_SHA })
  })

  it('refuses a shallow clone, whose git log would read the series short', () => {
    expect(() =>
      readLocalPatches({ root: '/fixture', runGit: fakeGit({ shallow: true }) })
    ).toThrow(/shallow/)
  })

  it('refuses an empty series, because a ruler that measures nothing is not a pass', () => {
    expect(() => readLocalPatches({ root: '/fixture', runGit: fakeGit({ log: '' }) })).toThrow(
      /so nothing was judged/
    )
  })
})

describe('changedPaths', () => {
  it('reads both the GitHub shape and the normalised one, so neither can intersect nothing', () => {
    expect(changedPaths({ files: [file('b.ts'), 'a.ts', file('b.ts')] })).toEqual(['a.ts', 'b.ts'])
    expect(changedPaths({ files: null })).toEqual([])
  })
})

describe('readOpenPulls', () => {
  it('keeps a list that agrees with changedFiles, without a second call per PR', () => {
    const pulls = readOpenPulls({
      root: '/fixture',
      runGh: fakeGh({
        pulls: [
          {
            number: 7,
            headRefName: 'b',
            headRefOid: 'abc',
            changedFiles: 2,
            files: [file('a.ts'), file('b.ts')]
          }
        ]
      })
    })

    expect(pulls).toEqual([
      { number: 7, headRefName: 'b', headRefOid: 'abc', files: ['a.ts', 'b.ts'] }
    ])
  })

  it('completes a list GitHub truncated, so a file it hid cannot pass', () => {
    const listed = Array.from({ length: 100 }, (_, index) => file(`src/filler-${index}.ts`))
    const hidden = 'src/hidden.ts'
    const pulls = readOpenPulls({
      root: '/fixture',
      runGh: fakeGh({
        pulls: [
          { number: 57091, headRefName: 'b', headRefOid: 'abc', changedFiles: 101, files: listed }
        ],
        files: () => `${listed.map((entry) => entry.path).join('\n')}\n${hidden}`
      })
    })

    expect(pulls[0].files).toHaveLength(101)
    expect(pulls[0].files).toContain(hidden)
  })

  it('refuses a completed list that still disagrees with changedFiles', () => {
    const listed = [file('a.ts')]
    expect(() =>
      readOpenPulls({
        root: '/fixture',
        runGh: fakeGh({
          pulls: [
            { number: 9, headRefName: 'b', headRefOid: 'abc', changedFiles: 4, files: listed }
          ],
          files: () => 'a.ts'
        })
      })
    ).toThrow(/cannot be verified/)
  })

  it('refuses a PR whose changedFiles it cannot read, rather than trusting a list of unknown length', () => {
    expect(() =>
      readOpenPulls({
        root: '/fixture',
        runGh: fakeGh({ pulls: [{ number: 9, headRefName: 'b', headRefOid: 'abc', files: [] }] })
      })
    ).toThrow(/no changedFiles/)
  })

  it('refuses an open list that hit its limit, where older PRs were not read at all', () => {
    const pulls = Array.from({ length: PULL_LIST_LIMIT }, (_, index) => ({
      number: index + 1,
      headRefName: 'b',
      headRefOid: 'abc',
      changedFiles: 0,
      files: []
    }))

    expect(() => readOpenPulls({ root: '/fixture', runGh: fakeGh({ pulls }) })).toThrow(
      /--limit 300/
    )
  })
})

describe('judgeOverlap', () => {
  const pendingOf =
    (shas, base = BASE) =>
    () => ({ base, pending: new Set(shas) })

  it('names the pull request, the file and the patch that landed after the branch', () => {
    const verdict = judgeOverlap({
      patches: parseLocalPatchLog(PATCH_LOG),
      pulls: [pull({ files: [file('src/main/ipc/runtime.ts')] })],
      pendingFor: pendingOf([SHA_A])
    })

    expect(verdict.findings).toHaveLength(1)
    expect(verdict.findings[0]).toMatchObject({ number: 600, base: BASE })
    expect(verdict.findings[0].files[0].file).toBe('src/main/ipc/runtime.ts')
    expect(verdict.findings[0].files[0].patches.map((entry) => entry.sha)).toEqual([SHA_A])
    expect(verdict.carriedCount).toBe(0)
  })

  it('reports a file every owning patch already covers as carried, not as a disagreement', () => {
    const verdict = judgeOverlap({
      patches: parseLocalPatchLog(PATCH_LOG),
      pulls: [pull({ files: [file('src/main/ipc/runtime.ts')] })],
      pendingFor: pendingOf([])
    })

    expect(verdict.findings).toEqual([])
    expect(verdict.carried).toHaveLength(1)
    expect(verdict.carriedCount).toBe(1)
  })

  it('counts the patches the branch already carries on a file that is still a finding', () => {
    const verdict = judgeOverlap({
      patches: parseLocalPatchLog(PATCH_LOG),
      pulls: [pull({ files: [file('src/main/ipc/runtime.ts')] })],
      pendingFor: pendingOf([SHA_A])
    })

    expect(verdict.findings[0].files[0].carried).toBe(1)
  })

  it('orders entries by pull request number, so the report is stable', () => {
    const verdict = judgeOverlap({
      patches: parseLocalPatchLog(PATCH_LOG),
      pulls: [
        pull({ number: 604, files: [file('src/main/ipc/runtime.ts')] }),
        pull({ number: 602, files: [file('local/lib/loop-acts.mjs')] })
      ],
      pendingFor: pendingOf([SHA_A, SHA_B])
    })

    expect(verdict.findings.map((entry) => entry.number)).toEqual([602, 604])
  })

  it('measures nothing into a pass: counts are reported even when the intersection is empty', () => {
    const verdict = judgeOverlap({
      patches: parseLocalPatchLog(PATCH_LOG),
      pulls: [pull({ files: [file('src/other.ts')] })],
      pendingFor: pendingOf([])
    })

    expect(verdict).toMatchObject({ patches: 2, patchFiles: 3, pulls: 1, fileCount: 0 })
  })

  it('refuses to judge without a resolver, because every file would read as carried', () => {
    expect(() => judgeOverlap({ patches: parseLocalPatchLog(PATCH_LOG), pulls: [] })).toThrow(
      /needs a pendingFor\(pull\) resolver/
    )
  })
})

describe('describeVerdict', () => {
  const failing = () =>
    judgeOverlap({
      patches: parseLocalPatchLog(PATCH_LOG),
      pulls: [
        pull({
          number: 601,
          headRefName: 'nplez1/webhooks',
          files: [file('src/main/ipc/runtime.ts')]
        })
      ],
      pendingFor: () => ({ base: BASE, pending: new Set([SHA_A]) })
    })

  it('says the PR, the branch, the file and the patch, and what to do about it', () => {
    const text = describeVerdict({
      line: 'refs/remotes/origin/main',
      lineSha: LINE_SHA,
      ...failing()
    })

    expect(text).toContain('PR #601 (nplez1/webhooks), forked from 81b3c26f073')
    expect(text).toContain('src/main/ipc/runtime.ts')
    expect(text).toContain(`patch ${SHA_A.slice(0, 11)} local(merge)`)
    expect(text).toContain('rebase the branch onto main')
    expect(text).toContain('LOCAL-PATCHES.md § Rules')
  })

  it('passes with the ref and SHA it measured, so a pass can be checked', () => {
    const text = describeVerdict({
      line: 'refs/remotes/origin/main',
      lineSha: LINE_SHA,
      ...judgeOverlap({
        patches: parseLocalPatchLog(PATCH_LOG),
        pulls: [pull({ files: [] })],
        pendingFor: () => ({ base: BASE, pending: new Set() })
      })
    })

    expect(text).toContain('pass')
    expect(text).toContain('2 local patch(es) touch 3 file(s)')
    expect(text).toContain('1 open PR(s) were read against refs/remotes/origin/main@bbd9146413e')
  })

  it('shows a carried overlap as an ordinary edit rather than dropping it from the report', () => {
    const text = describeVerdict({
      line: 'refs/remotes/origin/main',
      lineSha: LINE_SHA,
      ...judgeOverlap({
        patches: parseLocalPatchLog(PATCH_LOG),
        pulls: [pull({ files: [file('src/main/ipc/runtime.ts')] })],
        pendingFor: () => ({ base: BASE, pending: new Set() })
      })
    })

    expect(text).toContain('pass')
    expect(text).toContain('already carried')
    expect(text).not.toContain('LOCAL-PATCHES.md § Rules')
  })
})

describe('the CLI contract the check family reads', () => {
  const overlapping = () =>
    fixtures({
      pulls: [
        {
          number: 601,
          headRefName: 'nplez1/webhooks',
          headRefOid: 'abc',
          changedFiles: 1,
          files: [file('src/main/ipc/runtime.ts')]
        }
      ]
    })

  it('exits 1 with the finding as JSON when a patch landed after the branch', () => {
    const fixture = overlapping()
    try {
      const { code, out } = runCli(fixture, { runGit: fakeGit({ ancestors: [] }) })
      const verdict = JSON.parse(out)

      expect(code).toBe(1)
      expect(verdict.verdict).toBe('overlap')
      expect(verdict.lineSha).toBe(LINE_SHA)
      expect(verdict.findings[0].files[0].patches[0].sha).toBe(SHA_A)
    } finally {
      fixture.remove()
    }
  })

  it('exits 0 when every owning patch is already in the branch', () => {
    const fixture = overlapping()
    try {
      const runGit = fakeGit({
        ancestors: [
          [SHA_A, BASE],
          [SHA_B, BASE]
        ]
      })
      const { code, out } = runCli(fixture, { runGit })

      expect(code).toBe(0)
      expect(JSON.parse(out)).toMatchObject({ verdict: 'pass', carriedCount: 1, fileCount: 0 })
    } finally {
      fixture.remove()
    }
  })

  it('exits 0 on an empty intersection', () => {
    const fixture = fixtures({
      pulls: [
        {
          number: 601,
          headRefName: 'b',
          headRefOid: 'abc',
          changedFiles: 1,
          files: [file('src/other.ts')]
        }
      ]
    })
    try {
      expect(runCli(fixture).code).toBe(0)
      expect(JSON.parse(runCli(fixture).out).verdict).toBe('pass')
    } finally {
      fixture.remove()
    }
  })

  it('exits 2, never 0, when gh cannot answer — an unknown is not a clean intersection', () => {
    const fixture = fixtures()
    try {
      const { code, out, err } = runCli(fixture, {
        runGh: () => {
          throw new Error('gh: command not found')
        }
      })

      expect(code).toBe(2)
      expect(err).toContain('cannot tell')
      expect(err).toContain('gh: command not found')
      expect(JSON.parse(out).verdict).toBe('unknown')
    } finally {
      fixture.remove()
    }
  })

  it('exits 2 naming the PR when its merge base cannot be resolved', () => {
    const fixture = overlapping()
    try {
      const runGit = (args) => {
        if (args[0] === 'merge-base') {
          throw Object.assign(new Error('fatal: not a valid object name'), { status: 128 })
        }
        return fakeGit()(args)
      }
      const { code, err } = runCli(fixture, { runGit })

      expect(code).toBe(2)
      expect(err).toContain('PR #601')
      expect(err).toContain('not a valid object name')
    } finally {
      fixture.remove()
    }
  })

  it('exits 2 when the patch series is empty', () => {
    const fixture = fixtures({ log: '' })
    try {
      const { code, err } = runCli(fixture)

      expect(code).toBe(2)
      expect(err).toContain('so nothing was judged')
    } finally {
      fixture.remove()
    }
  })

  it('reads the fork line live, so a patch that landed on GitHub main is not missed', () => {
    const fixture = fixtures()
    try {
      const runGit = fakeGit({ log: readFileSync(fixture.patchList, 'utf8') })
      runCli(fixture, { runGit })

      expect(runGit.calls).toContainEqual([
        'fetch',
        '--quiet',
        '--no-tags',
        'origin',
        '+main:refs/remotes/origin/main'
      ])
    } finally {
      fixture.remove()
    }
  })

  it('exits 2 when the line cannot be refreshed, rather than judging a stale one', () => {
    const fixture = fixtures()
    try {
      const runGit = fakeGit({ log: readFileSync(fixture.patchList, 'utf8'), fetchFails: true })
      const { code, err } = runCli(fixture, { runGit })

      expect(code).toBe(2)
      expect(err).toContain('could not refresh refs/remotes/origin/main')
    } finally {
      fixture.remove()
    }
  })

  it('asks ancestry only for the patches that own an overlapping file', () => {
    const fixture = fixtures({
      log: `${PATCH_LOG}${record(SHA_C, 'local(lint): elsewhere', ['src/elsewhere.ts'])}`
    })
    try {
      const runGit = fakeGit({ log: readFileSync(fixture.patchList, 'utf8') })
      runCli(fixture, {
        runGit,
        runGh: fakeGh({
          pulls: [
            {
              number: 601,
              headRefName: 'b',
              headRefOid: 'abc',
              changedFiles: 1,
              files: [file('src/main/ipc/runtime.ts')]
            }
          ]
        })
      })
      const probes = runGit.calls.filter(
        (args) => args[0] === 'merge-base' && args[1] === '--is-ancestor'
      )

      expect(probes).toHaveLength(2)
      expect(probes.map((args) => args[2])).toEqual([SHA_A, SHA_B])
    } finally {
      fixture.remove()
    }
  })
})

describe('branchNameFor', () => {
  it('turns each fork-line spelling into the name the compare API takes', () => {
    expect(branchNameFor('refs/remotes/origin/main')).toBe('main')
    expect(branchNameFor('refs/heads/main')).toBe('main')
    expect(branchNameFor('main')).toBe('main')
  })
})

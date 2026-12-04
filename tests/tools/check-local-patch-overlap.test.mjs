import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  GH_FILES_PER_PR,
  PULL_LIST_LIMIT,
  describeVerdict,
  judgeOverlap,
  main,
  parseLocalPatchLog
} from '../../local/check-local-patch-overlap.mjs'

const SHA_A = '4fc4ac18cb9a1b2c3d4e5f60718293a4b5c6d7e8'
const SHA_B = 'cfa65f6c6430a1b2c3d4e5f60718293a4b5c6d7e'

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

const pull = (over = {}) => ({
  number: 600,
  headRefName: 'nplez1/patch',
  headRefOid: 'abc',
  files: [],
  ...over
})
const file = (path) => ({ path })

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

describe('judgeOverlap', () => {
  it('names the pull request, the file and the patch', () => {
    const verdict = judgeOverlap({
      patches: parseLocalPatchLog(PATCH_LOG),
      pulls: [pull({ number: 601, files: [file('src/main/ipc/runtime.ts')] })]
    })

    expect(verdict.findings).toHaveLength(1)
    expect(verdict.findings[0].number).toBe(601)
    expect(verdict.findings[0].files).toHaveLength(1)
    expect(verdict.findings[0].files[0].file).toBe('src/main/ipc/runtime.ts')
    expect(verdict.findings[0].files[0].patches.map((patch) => patch.sha)).toEqual([SHA_A, SHA_B])
    expect(verdict.fileCount).toBe(1)
  })

  it('is a pass with no findings and still reports what it measured', () => {
    const verdict = judgeOverlap({
      patches: parseLocalPatchLog(PATCH_LOG),
      pulls: [pull({ files: [file('src/renderer/src/App.tsx')] })]
    })

    expect(verdict.findings).toEqual([])
    expect(verdict).toMatchObject({ patches: 2, patchFiles: 3, pulls: 1 })
  })

  it('reads the containment of each patch as context, not as a filter', () => {
    const verdict = judgeOverlap({
      patches: parseLocalPatchLog(PATCH_LOG),
      pulls: [pull({ files: [file('src/main/ipc/runtime.ts')] })],
      contains: (sha) => sha === SHA_A
    })

    expect(verdict.findings[0].files[0].patches.map((patch) => patch.inBranch)).toEqual([
      true,
      false
    ])
  })

  it('orders findings by pull request number, so the report is stable', () => {
    const verdict = judgeOverlap({
      patches: parseLocalPatchLog(PATCH_LOG),
      pulls: [
        pull({ number: 604, files: [file('src/main/ipc/runtime.ts')] }),
        pull({ number: 602, files: [file('local/lib/loop-acts.mjs')] })
      ]
    })

    expect(verdict.findings.map((finding) => finding.number)).toEqual([602, 604])
  })
})

describe('describeVerdict', () => {
  it('says the PR, the file and the patch, and whether the branch already carries it', () => {
    const text = describeVerdict(
      judgeOverlap({
        patches: parseLocalPatchLog(PATCH_LOG),
        pulls: [
          pull({
            number: 601,
            headRefName: 'nplez1/webhooks',
            files: [file('src/main/ipc/runtime.ts')]
          })
        ],
        contains: () => false
      })
    )

    expect(text).toContain('PR #601 (nplez1/webhooks)')
    expect(text).toContain('src/main/ipc/runtime.ts')
    expect(text).toContain(`patch ${SHA_A.slice(0, 11)} local(merge)`)
    expect(text).toContain('the branch does not carry that patch')
    expect(text).toContain('LOCAL-PATCHES.md § Rules')
  })

  it('reports an unknown containment as unknown rather than as agreement', () => {
    const text = describeVerdict(
      judgeOverlap({
        patches: parseLocalPatchLog(PATCH_LOG),
        pulls: [pull({ files: [file('local/lib/loop-acts.mjs')] })]
      })
    )

    expect(text).toContain('is unknown')
  })

  it('counts what a pass measured, so "pass" cannot mean "looked at nothing"', () => {
    const text = describeVerdict(
      judgeOverlap({ patches: parseLocalPatchLog(PATCH_LOG), pulls: [pull({ files: [] })] })
    )

    expect(text).toContain('pass')
    expect(text).toContain('2 local patch(es) touch 3 file(s)')
    expect(text).toContain('1 open PR(s) were read')
  })
})

/** Injected git: the fixture patch list, and the three ancestry probes containment needs. */
function fakeGit(patchList, { ancestors = [], present = ['abc'] } = {}) {
  return (args) => {
    if (args[0] === 'rev-parse') {
      return ''
    }
    if (args[0] === 'log') {
      return readFileSync(patchList, 'utf8')
    }
    if (args[0] === 'cat-file') {
      if (present.includes(args[2].replace('^{commit}', ''))) {
        return ''
      }
      throw Object.assign(new Error('missing'), { status: 128 })
    }
    if (args[0] === 'merge-base') {
      if (ancestors.includes(args[3])) {
        return ''
      }
      throw Object.assign(new Error('not an ancestor'), { status: 1 })
    }
    throw new Error(`unexpected git call: ${args.join(' ')}`)
  }
}

function runCli(fixture, { argv = ['--json'], runGh, ...rest } = {}) {
  const out = []
  const err = []
  const code = main(argv, {
    root: fixture.dir,
    repo: 'nplez1/orca',
    runGit: fakeGit(fixture.patchList),
    runGh:
      runGh ??
      ((args) => {
        if (args[0] === 'pr' && args[1] === 'list') {
          return fixture.readPulls()
        }
        throw new Error(`unexpected gh call: ${args.join(' ')}`)
      }),
    log: (line) => out.push(line),
    error: (line) => err.push(line),
    ...rest
  })
  return { code, out: out.join('\n'), err: err.join('\n') }
}

describe('the CLI contract the check family reads', () => {
  it('exits 1 with the finding as JSON when an open PR changes a file a patch owns', () => {
    const fixture = fixtures({
      pulls: [
        pull({
          number: 601,
          headRefName: 'nplez1/webhooks',
          files: [file('src/main/ipc/runtime.ts')]
        })
      ]
    })
    try {
      const { code, out } = runCli(fixture)
      const verdict = JSON.parse(out)

      expect(code).toBe(1)
      expect(verdict.verdict).toBe('overlap')
      expect(verdict.findings[0].files[0].patches[0].sha).toBe(SHA_A)
    } finally {
      fixture.remove()
    }
  })

  it('exits 0 when the intersection is empty', () => {
    const fixture = fixtures({ pulls: [pull({ files: [file('src/renderer/src/App.tsx')] })] })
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

  it('exits 2 when the patch series is empty, because nothing was judged', () => {
    const fixture = fixtures({ log: '' })
    try {
      const { code, err } = runCli(fixture)

      expect(code).toBe(2)
      expect(err).toContain('so nothing was judged')
    } finally {
      fixture.remove()
    }
  })

  it('completes a listing GitHub truncated at 100 files, so a hidden overlap cannot pass', () => {
    const listed = Array.from({ length: GH_FILES_PER_PR }, (_, index) =>
      file(`src/filler-${index}.ts`)
    )
    const hidden = 'src/main/ipc/runtime.ts'
    const fixture = fixtures({ pulls: [pull({ number: 700, files: listed })] })
    try {
      const { code, out } = runCli(fixture, {
        runGh: (args) => {
          if (args[0] === 'pr' && args[1] === 'list') {
            return fixture.readPulls()
          }
          if (args[0] === 'pr' && args[1] === 'diff') {
            return `${listed.map((entry) => entry.path).join('\n')}\n${hidden}\n`
          }
          throw new Error(`unexpected gh call: ${args.join(' ')}`)
        }
      })

      expect(code).toBe(1)
      expect(JSON.parse(out).findings[0].files[0].file).toBe(hidden)
    } finally {
      fixture.remove()
    }
  })

  it('exits 2 when the open list itself hit its limit', () => {
    const fixture = fixtures({
      pulls: Array.from({ length: PULL_LIST_LIMIT }, (_, index) => pull({ number: index + 1 }))
    })
    try {
      const { code, err } = runCli(fixture)

      expect(code).toBe(2)
      expect(err).toContain(`--limit ${PULL_LIST_LIMIT}`)
    } finally {
      fixture.remove()
    }
  })
})

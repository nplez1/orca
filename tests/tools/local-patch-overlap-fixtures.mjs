// The fixtures both `check-local-patch-overlap*.test.mjs` files drive the real check with: a patch
// series as `git log` prints it, and the two `gh` answers (the fork's open pull requests, and the
// upstream search for fork-headed ones). Kept apart from the tests so a second file can judge the same
// series without restating it, and so neither test file carries a copy of the other's literals.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { main } from '../../local/check-local-patch-overlap.mjs'

export const SHA_A = '4fc4ac18cb9a1b2c3d4e5f60718293a4b5c6d7e8'
export const SHA_B = 'cfa65f6c6430a1b2c3d4e5f60718293a4b5c6d7e'
export const SHA_DOCS = '2badaa2e1770a1b2c3d4e5f60718293a4b5c6d7e'
export const SHA_C = '43df32543770a1b2c3d4e5f60718293a4b5c6d7e'
export const LINE_SHA = 'bbd9146413ece308ae0cc808e57d104c534d4721'
export const BASE = '81b3c26f07318b4c6350c6b7e5c55bc64da1f50b'

/** `git log --format=<RECORD>%H<FIELD>%s --name-only` output for one commit, blank line and all. */
export const record = (sha, subject, files) =>
  `\x1e${sha}\x1f${subject}\n\n${files.map((file) => `${file}\n`).join('')}`

export const PATCH_LOG = [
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
export const BODY_MATCH_LOG = `${PATCH_LOG}${record(
  SHA_DOCS,
  'docs(fork): the np.30 release notes',
  ['docs/release-notes.md']
)}`

export const FORK_BASE = { repo: 'nplez1/orca', branch: 'main' }
export const pull = (over = {}) => ({
  number: 600,
  repo: 'nplez1/orca',
  baseRefName: 'main',
  headRefName: 'nplez1/x',
  headRefOid: 'abc',
  files: [],
  ...over
})
export const file = (path) => ({ path })

/** A scratch directory holding the fixture patch list and the fixture `gh` answer. */
export function fixtures({ log = PATCH_LOG, pulls = [] } = {}) {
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
export function fakeGit({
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

export function fakeGh({ pulls = [], files = () => '', apiBase = BASE, upstream = null } = {}) {
  return (args) => {
    if (args[0] === 'api' && String(args[2] ?? '').endsWith('/files?per_page=100')) {
      return files(Number(/\/pulls\/(\d+)\//.exec(args[2])?.[1]))
    }
    if (args[0] === 'api' && String(args[1] ?? '').startsWith('search/issues')) {
      if (upstream === null) {
        return JSON.stringify({ total_count: 0, items: [] })
      }
      return JSON.stringify({
        total_count: upstream.total ?? upstream.items.length,
        incomplete_results: upstream.incomplete === true,
        items: upstream.items.map((number) => ({ number }))
      })
    }
    if (args[0] === 'api') {
      return JSON.stringify({ merge_base_commit: { sha: apiBase } })
    }
    if (args[0] === 'pr' && args[1] === 'list') {
      return JSON.stringify(pulls.map((entry) => ({ baseRefName: 'main', ...entry })))
    }
    if (args[0] === 'pr' && args[1] === 'view') {
      const found = upstream?.pull ?? null
      if (!found || String(found.number) !== String(args[2])) {
        throw new Error(`unexpected gh pr view ${args[2]}`)
      }
      return JSON.stringify({ baseRefName: 'main', ...found })
    }
    throw new Error(`unexpected gh call: ${args.join(' ')}`)
  }
}

/** `{ code, out, err }` from the real `main`, driven by the fixture directory. */
export function runCli(fixture, { argv = ['--json'], runGit, runGh, ...rest } = {}) {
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

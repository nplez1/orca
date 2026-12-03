// `--no-shadow` is a deployment override, so it is tested where it can go wrong: the flag must reach the
// decision (a typo would leave shadow on and merge nothing), `--enforce` must not imply it, and the counter it
// overrides must stay readable rather than being reported as empty.
//
// The merge argv is tested for the same reason: it shipped as a literal `--merge`, and main's ruleset allows
// squash only, so every precondition passed and the merge call was refused by the base branch policy.
//
//   node --test local/merge-if-ready.test.mjs
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  MERGE_METHOD,
  SHADOW_LIMIT,
  effectiveShadow,
  mergeArgv,
  parseArgs,
  readPolicy,
  recordShadowDecision,
  shadowFor,
  shadowPath,
  shadowState
} from './merge-if-ready.mjs'

test('the flag is parsed, and absent means shadow mode still applies', () => {
  assert.equal(parseArgs(['--pr', '42']).noShadow, false)
  assert.equal(parseArgs(['--pr', '42', '--enforce', '--no-shadow']).noShadow, true)
})

test("the deployment's policy supplies both defaults, and the flags still override it", () => {
  const enforcing = { enforce: true, shadow: false }
  const trial = { enforce: false, shadow: true }
  assert.deepEqual(
    [parseArgs(['--pr', '42'], enforcing).enforce, parseArgs(['--pr', '42'], enforcing).noShadow],
    [true, true]
  )
  // Why: the escape hatch has to reach the decision, or putting one PR back through the trial is impossible
  // without editing the file the whole deployment reads.
  assert.equal(parseArgs(['--pr', '42', '--shadow'], enforcing).noShadow, false)
  assert.equal(parseArgs(['--pr', '42', '--no-enforce'], enforcing).enforce, false)
  assert.deepEqual(
    [parseArgs(['--pr', '42'], trial).enforce, parseArgs(['--pr', '42'], trial).noShadow],
    [false, false]
  )
})

test('an unreadable policy falls back to shadow, because the bad failure is merging unwatched', () => {
  assert.deepEqual(readPolicy('/nonexistent/merge-policy.json'), {
    enforce: false,
    shadow: true,
    method: 'squash',
    why: ''
  })
})

test(`the merge argv names ${MERGE_METHOD}, the only method main's ruleset permits`, () => {
  const argv = mergeArgv({ pr: 42, repo: 'nplez1/orca', head: 'abc123' })
  assert.deepEqual(argv, [
    'pr',
    'merge',
    '42',
    '--repo',
    'nplez1/orca',
    '--squash',
    '--match-head-commit',
    'abc123'
  ])
  // Why both: `--merge` is what the base branch policy refuses, and the head pin is what keeps the merged
  // revision the gated one — losing either is silent until a merge fails or lands the wrong tree.
  assert.equal(argv.includes('--merge'), false, 'a merge commit is not a permitted method here')
  assert.deepEqual(argv.slice(-2), ['--match-head-commit', 'abc123'])
})

test('the deployment can name another method, and an unusable one falls back to squash', () => {
  assert.match(mergeArgv({ pr: 1, head: 'def', method: 'rebase' }).join(' '), / --rebase /)
  // Why: a typo in the policy must not become an `--unknownmethod` flag that only fails at the merge call.
  const path = join(mkdtempSync(join(tmpdir(), 'merge-policy-')), 'merge-policy.json')
  writeFileSync(path, JSON.stringify({ method: 'teleport' }))
  assert.equal(readPolicy(path).method, 'squash')
})

test('the one merge call goes through the argv builder, so a literal cannot come back', () => {
  const source = readFileSync(new URL('./merge-if-ready.mjs', import.meta.url), 'utf8')
  assert.match(source, /execFileSync\(\s*'gh',\s*mergeArgv\(/)
  assert.equal(
    source.includes("'--merge'"),
    false,
    'the refused method appears nowhere in the script'
  )
})

test('--enforce does not skip shadow, and --no-shadow does', () => {
  const commonDir = mkdtempSync(join(tmpdir(), 'merge-if-ready-'))
  // `shadowFor` is what `main` hands its parsed options to, so an `|| options.enforce` added there turns the
  // first assertion red. A `main` that bypassed it would not be caught here.
  assert.equal(
    shadowFor({ commonDir, options: parseArgs(['--pr', '42', '--enforce']) }).enabled,
    true
  )
  assert.equal(
    shadowFor({ commonDir, options: parseArgs(['--pr', '42', '--enforce', '--no-shadow']) })
      .enabled,
    false
  )
})

test('--no-shadow disables it whatever the counter holds, and leaves the counter alone', () => {
  const commonDir = mkdtempSync(join(tmpdir(), 'merge-if-ready-'))
  recordShadowDecision({ commonDir, entry: { pr: 7, head: 'abc', refusals: [], passes: [] } })
  recordShadowDecision({ commonDir, entry: { pr: 8, head: 'def', refusals: [], passes: [] } })
  const seed = readFileSync(shadowPath(commonDir), 'utf8')

  const overridden = effectiveShadow({ commonDir, noShadow: true })
  assert.equal(overridden.enabled, false)
  // The override reports the real counter instead of pretending nothing was logged.
  assert.equal(overridden.count, 2)
  assert.equal(overridden.limit, SHADOW_LIMIT)
  assert.equal(readFileSync(shadowPath(commonDir), 'utf8'), seed, 'the override writes nothing')

  assert.equal(shadowState({ commonDir }).enabled, true, 'a run without the flag resumes shadow')
})

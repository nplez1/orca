// `--no-shadow` is a deployment override, so it is tested where it can go wrong: the flag must reach the
// decision (a typo would leave shadow on and merge nothing), `--enforce` must not imply it, and the counter it
// overrides must stay readable rather than being reported as empty.
//
// The merge argv is tested for the same reason: it shipped as a literal `--merge`, and main's ruleset allows
// squash only, so every precondition passed and the merge call was refused by the base branch policy.
//
// The printed record is tested at the boundary a consumer reads, because `merged` is tri-state there: a consumer
// written next month that tests `if (!merged)` would turn "nobody knows whether it merged" back into "it did not".
//
//   node --test local/merge-if-ready.test.mjs
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { landMerge } from './merge-landing.mjs'
import {
  SHADOW_LIMIT,
  decisionRecord,
  effectiveShadow,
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
    why: ''
  })
})

// Why the argv and not just the flag: the merge call shipped as a literal `--merge`, and main's ruleset
// permits squash alone, so every precondition passed and the merge was refused by the base branch policy.
// Both vectors — the approval and the merge request — and the order between them are pinned in
// `local/merge-landing.test.mjs`.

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

test('an unknown outcome reaches the printed record as null, not as "did not merge"', () => {
  const head = 'a'.repeat(40)
  const landing = landMerge({
    pr: 520,
    head,
    artifact: { head, base: 'b'.repeat(40), findings: [] },
    commonDir: '/common',
    gates: { unit: { ok: true, reason: 'gate 1 not required' }, lint: { ok: true } },
    run: (argv) => {
      if (argv[1] === 'view') {
        return JSON.stringify({ reviews: [] })
      }
      if (argv[0] === 'api' && argv[2] === 'PUT') {
        throw Object.assign(new Error('Command failed: gh api …'), {
          stdout: '',
          stderr: 'dial tcp: lookup api.github.com: no such host\n'
        })
      }
      return ''
    }
  })
  assert.equal(landing.outcome, 'unknown')
  const record = decisionRecord({
    decision: { pr: 520, head, merge: false, refusals: [landing.problem], passes: [] },
    landing,
    options: { enforce: true, noShadow: true }
  })
  // Why the printed boundary and not the return value: a consumer reads this JSON, and `if (!merged)` on it
  // would turn "nobody knows whether it merged" back into "it did not" — one level out from the landing step.
  assert.equal(record.merged, null)
  assert.equal(record.mergeOutcome, 'unknown')
  assert.equal(record.mergeSha, null)
  assert.equal(JSON.parse(JSON.stringify(record)).merged, null, 'and it survives the printer')
  assert.match(record.refusals.join(' '), /outcome is unknown/)

  // And the other two states stay distinct from it.
  assert.equal(
    decisionRecord({
      decision: { merge: false, refusals: ['the base is red'] },
      landing: null,
      options: {}
    }).merged,
    false
  )
  assert.equal(
    decisionRecord({
      decision: { merge: false, refusals: [] },
      landing: {
        ok: true,
        outcome: 'merged',
        merged: true,
        sha: 'c'.repeat(40),
        approval: 'submitted'
      },
      options: { enforce: true }
    }).mergeOutcome,
    'merged'
  )
})

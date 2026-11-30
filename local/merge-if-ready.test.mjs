// `--no-shadow` is a deployment override, so it is tested where it can go wrong: the flag must reach the
// decision (a typo would leave shadow on and merge nothing), `--enforce` must not imply it, and the counter it
// overrides must stay readable rather than being reported as empty.
//
//   node --test local/merge-if-ready.test.mjs
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  SHADOW_LIMIT,
  effectiveShadow,
  parseArgs,
  recordShadowDecision,
  shadowFor,
  shadowPath,
  shadowState
} from './merge-if-ready.mjs'

test('the flag is parsed, and absent means shadow mode still applies', () => {
  assert.equal(parseArgs(['--pr', '42']).noShadow, false)
  assert.equal(parseArgs(['--pr', '42', '--enforce', '--no-shadow']).noShadow, true)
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

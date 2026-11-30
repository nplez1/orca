// `--no-shadow` is a deployment override, so it is tested where it can go wrong: the flag must reach the
// decision (a typo would leave shadow on and merge nothing), and it must not be reachable by accident from
// the counter it overrides.
//
//   node --test local/merge-if-ready.test.mjs
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { SHADOW_LIMIT, effectiveShadow, parseArgs, shadowState } from './merge-if-ready.mjs'

test('the flag is parsed, and absent means shadow mode still applies', () => {
  assert.equal(parseArgs(['--pr', '42']).noShadow, false)
  assert.equal(parseArgs(['--pr', '42', '--enforce', '--no-shadow']).noShadow, true)
})

test('--enforce does not skip shadow on its own', () => {
  assert.equal(parseArgs(['--pr', '42', '--enforce']).noShadow, false)
})

test('--no-shadow disables it whatever the counter holds', () => {
  const commonDir = mkdtempSync(join(tmpdir(), 'merge-if-ready-'))
  assert.equal(effectiveShadow({ commonDir }).enabled, true)
  assert.equal(effectiveShadow({ commonDir, noShadow: true }).enabled, false)
  // The counter is untouched: the override does not pretend a merge was logged.
  assert.equal(shadowState({ commonDir }).count, 0)
  assert.equal(effectiveShadow({ commonDir, noShadow: true }).limit, SHADOW_LIMIT)
})

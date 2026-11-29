// A red base raises exactly one repair and sets one hold. The hold is the safety-critical half: it is read
// by dispatch-guard, loop-step and merge-if-ready, so a hold that a green base cannot clear — or that a
// script clears when Hermes set it — is the failure worth a fixture.

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  HOLD_SOURCE,
  REPAIR_BOT,
  applyBaseHealth,
  clearHold,
  evaluateBaseHealth,
  failingIdentities,
  holdPath,
  readHold,
  readRepairs,
  repairKey,
  writeHold
} from '../../local/base-health.mjs'

const dirs = []

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function tmp() {
  const dir = mkdtempSync(join(tmpdir(), 'orca-base-health-'))
  dirs.push(dir)
  return dir
}

const BASE = 'c'.repeat(40)
const redVerdict = {
  revision: BASE,
  exitCode: 1,
  unexpected: [{ file: 'src/a.test.ts', test: 'adds', detail: 'boom' }]
}
const greenVerdict = { revision: BASE, exitCode: 0, unexpected: [], known: [] }

describe('judging the base', () => {
  it('is red when the unit verdict failed, and names the failing identities', () => {
    const decision = evaluateBaseHealth({ base: BASE, verdict: redVerdict, lintVerdict: null })
    expect(decision).toMatchObject({ status: 'red', red: true })
    expect(decision.evidence.failures).toEqual(['src/a.test.ts › adds'])
    expect(decision.hold).toMatchObject({ active: true, source: HOLD_SOURCE, base: BASE })
    expect(decision.repair).toMatchObject({ kind: 'repair', for: REPAIR_BOT, raise: true })
  })

  it('is red when lint failed, even with a green suite', () => {
    const decision = evaluateBaseHealth({
      base: BASE,
      verdict: greenVerdict,
      lintVerdict: { revision: BASE, allPassed: false, failed: ['lint'] }
    })
    expect(decision.red).toBe(true)
    expect(decision.repair.evidence.lintSteps).toEqual(['lint'])
  })

  it('is green with no hold when both verdicts passed', () => {
    const decision = evaluateBaseHealth({
      base: BASE,
      verdict: greenVerdict,
      lintVerdict: { revision: BASE, allPassed: true }
    })
    expect(decision).toMatchObject({ status: 'green', red: false, repair: null })
    expect(decision.hold.active).toBe(false)
  })

  // Why not red: a hold on every base nobody has gated would stop the system on its first day.
  it('is unknown, not red, when nothing was recorded', () => {
    expect(evaluateBaseHealth({ base: BASE, verdict: null, lintVerdict: null })).toMatchObject({
      status: 'unknown',
      red: false
    })
  })
})

describe('one repair item per red base', () => {
  it('files once, then not again for the same revision and red set', () => {
    const decision = evaluateBaseHealth({ base: BASE, verdict: redVerdict, lintVerdict: null })
    const again = evaluateBaseHealth({
      base: BASE,
      verdict: redVerdict,
      lintVerdict: null,
      repairs: { [decision.repair.key]: { raisedAt: 'now' } }
    })
    expect(again.repair).toMatchObject({ raise: false, alreadyRaised: true })
  })

  it('files again when the base stays red for a different reason', () => {
    const first = evaluateBaseHealth({ base: BASE, verdict: redVerdict, lintVerdict: null })
    const second = evaluateBaseHealth({
      base: BASE,
      verdict: { ...redVerdict, unexpected: [{ file: 'src/b.test.ts', test: 'other' }] },
      lintVerdict: null
    })
    expect(second.repair.key).not.toBe(first.repair.key)
    expect(second.repair.raise).toBe(true)
  })

  it('reads a key already on the board as raised, without needing the ledger', () => {
    const decision = evaluateBaseHealth({ base: BASE, verdict: redVerdict, lintVerdict: null })
    const onBoard = evaluateBaseHealth({
      base: BASE,
      verdict: redVerdict,
      lintVerdict: null,
      board: [{ key: decision.repair.key }]
    })
    expect(onBoard.repair).toMatchObject({ raise: false, board: 'read' })
  })

  it('keys the item on the revision and the red set, not the clock', () => {
    const key = repairKey({ base: BASE, verdict: redVerdict, lintVerdict: null })
    expect(key).toMatch(/^base-repair:c{12}:[0-9a-f]{8}$/)
    expect(repairKey({ base: BASE, verdict: redVerdict, lintVerdict: null })).toBe(key)
    expect(failingIdentities(redVerdict)).toEqual(['src/a.test.ts › adds'])
  })
})

describe('the global hold', () => {
  it('round-trips, and is absent when never set', () => {
    const commonDir = tmp()
    expect(readHold({ commonDir })).toEqual({ active: false })
    writeHold({ commonDir, reason: 'the base is red', base: BASE })
    expect(readHold({ commonDir })).toMatchObject({
      active: true,
      reason: 'the base is red',
      source: HOLD_SOURCE
    })
    expect(holdPath(commonDir)).toContain('orca-merge')
  })

  it('clears its own hold and leaves another source’s alone', () => {
    const commonDir = tmp()
    writeHold({ commonDir, reason: 'red base' })
    expect(clearHold({ commonDir }).cleared).toBe(true)
    expect(readHold({ commonDir }).active).toBe(false)

    writeHold({ commonDir, reason: 'the owner says stop', source: 'hermes' })
    const attempt = clearHold({ commonDir, source: HOLD_SOURCE })
    expect(attempt.cleared).toBe(false)
    expect(attempt.reason).toMatch(/set by hermes/)
    expect(readHold({ commonDir }).active).toBe(true)
  })

  // Why: the file existing is the hold. A damaged one must not read as "no hold", which would merge on a
  // base nobody can prove is green.
  it('treats a damaged hold file as a hold', () => {
    const commonDir = tmp()
    writeHold({ commonDir, reason: 'x' })
    writeFileSync(holdPath(commonDir), '{ not json')
    expect(readHold({ commonDir })).toMatchObject({ active: true, source: 'unreadable' })
  })

  it('has a repairs ledger that starts empty and survives being read', () => {
    expect(readRepairs({ commonDir: tmp() })).toEqual({})
  })

  // Why: an owner's stop and a red base are different reasons. Replacing the first with the second would
  // clear the owner's hold the moment the base went green.
  it('applies a red base without overwriting a hold it does not own', () => {
    const commonDir = tmp()
    writeHold({ commonDir, reason: 'the owner says stop', source: 'hermes' })
    const decision = evaluateBaseHealth({ base: BASE, verdict: redVerdict, lintVerdict: null })
    const applied = applyBaseHealth({ commonDir, decision })
    expect(applied.retained).toBe(true)
    expect(applied.raised).toBe(true)
    expect(readHold({ commonDir })).toMatchObject({
      source: 'hermes',
      reason: 'the owner says stop'
    })
    expect(Object.keys(readRepairs({ commonDir }))).toEqual([decision.repair.key])
  })

  it('sets its own hold, and clears it when the base goes green', () => {
    const commonDir = tmp()
    applyBaseHealth({
      commonDir,
      decision: evaluateBaseHealth({ base: BASE, verdict: redVerdict, lintVerdict: null })
    })
    expect(readHold({ commonDir })).toMatchObject({ active: true, source: HOLD_SOURCE })

    applyBaseHealth({
      commonDir,
      decision: evaluateBaseHealth({ base: BASE, verdict: greenVerdict, lintVerdict: null })
    })
    expect(readHold({ commonDir }).active).toBe(false)
  })
})

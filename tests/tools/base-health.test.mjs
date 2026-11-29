// A red base raises exactly one repair and sets one hold. The hold is the safety-critical half: it is read
// by dispatch-guard, loop-step and merge-if-ready, so a hold that a green base cannot clear — or that a
// script clears when Hermes set it — is the failure worth a fixture.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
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
  parseArgs,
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

  // Why: lint runs far more often than the suite, so a red lint with no suite verdict is the ordinary shape.
  // Reading `verdict.exitCode` on the null crashed the tick before it could set the hold.
  it('is red for a lint failure with no unit verdict at all', () => {
    const decision = evaluateBaseHealth({
      base: BASE,
      verdict: null,
      lintVerdict: { revision: BASE, allPassed: false, failed: ['lint'] }
    })
    expect(decision).toMatchObject({ red: true, status: 'red' })
    expect(decision.evidence.unit).toBe('no verdict')
    expect(decision.repair.raise).toBe(true)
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

  // Why half the evidence is not green: a base held for a red suite used to clear its own hold as soon as it
  // advanced to a revision carrying only a lint marker, with no evidence the suite had been repaired.
  it('is unknown, not green, when only one kind of evidence is present — and does not clear the hold', () => {
    expect(
      evaluateBaseHealth({ base: BASE, verdict: null, lintVerdict: { allPassed: true } }).status
    ).toBe('unknown')
    expect(
      evaluateBaseHealth({ base: BASE, verdict: greenVerdict, lintVerdict: null }).status
    ).toBe('unknown')
    const commonDir = tmp()
    applyBaseHealth({
      commonDir,
      root: commonDir,
      decision: evaluateBaseHealth({ base: BASE, verdict: redVerdict, lintVerdict: null })
    })
    applyBaseHealth({
      commonDir,
      root: commonDir,
      decision: evaluateBaseHealth({ base: BASE, verdict: null, lintVerdict: { allPassed: true } })
    })
    expect(readHold({ root: commonDir }).active).toBe(true)
  })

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

  // Why the key carries no revision: a docs-only commit on a still-red base carries the same governing verdict
  // and the same failures, and keying on the revision filed a second item for the first one's bug.
  it('files once for the same red set reached by a different base revision', () => {
    const decision = evaluateBaseHealth({ base: BASE, verdict: redVerdict, lintVerdict: null })
    const later = evaluateBaseHealth({
      base: 'd'.repeat(40),
      verdict: { ...redVerdict, revision: 'd'.repeat(40) },
      lintVerdict: null,
      repairs: { [decision.repair.key]: { raisedAt: 'now' } }
    })
    expect(later.repair.key).toBe(decision.repair.key)
    expect(later.repair.raise).toBe(false)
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

  it('keys the item on the red set, not the clock', () => {
    const key = repairKey({ verdict: redVerdict, lintVerdict: null })
    expect(key).toMatch(/^base-repair:[0-9a-f]{12}$/)
    expect(repairKey({ verdict: redVerdict, lintVerdict: null })).toBe(key)
    expect(failingIdentities(redVerdict)).toEqual(['src/a.test.ts › adds'])
  })
})

describe('the global hold', () => {
  it('round-trips, and is absent when never set', () => {
    const commonDir = tmp()
    expect(readHold({ root: commonDir })).toEqual({ active: false })
    writeHold({ root: commonDir, reason: 'the base is red', base: BASE })
    expect(readHold({ root: commonDir })).toMatchObject({
      active: true,
      reason: 'the base is red',
      source: HOLD_SOURCE
    })
    expect(holdPath(commonDir)).toContain('hold.json')
  })

  it('clears its own hold and leaves another source’s alone', () => {
    const commonDir = tmp()
    writeHold({ root: commonDir, reason: 'red base' })
    expect(clearHold({ root: commonDir }).cleared).toBe(true)
    expect(readHold({ root: commonDir }).active).toBe(false)

    writeHold({ root: commonDir, reason: 'the owner says stop', source: 'hermes' })
    const attempt = clearHold({ root: commonDir, source: HOLD_SOURCE })
    expect(attempt.cleared).toBe(false)
    expect(attempt.reason).toMatch(/set by hermes/)
    expect(readHold({ root: commonDir }).active).toBe(true)
  })

  it('treats a disabled or damaged hold file as a hold', () => {
    const commonDir = tmp()
    writeHold({ root: commonDir, reason: 'x' })
    writeFileSync(holdPath(commonDir), '{"active":false}')
    expect(readHold({ root: commonDir }).active).toBe(true)
    writeFileSync(holdPath(commonDir), '{ not json')
    expect(readHold({ root: commonDir })).toMatchObject({ active: true, source: 'unreadable' })
  })

  it('records --hold under hermes unless a source is named, and refuses a missing value', () => {
    const options = parseArgs(['--hold', 'the owner says stop'])
    expect(options).toMatchObject({ hold: 'the owner says stop', source: 'hermes' })
    expect(parseArgs(['--hold', 'x', '--source', 'ops']).source).toBe('ops')
    expect(() => parseArgs(['--hold'])).toThrow(/needs a value/)
  })

  it('has a repairs ledger that starts empty and survives being read', () => {
    expect(readRepairs({ commonDir: tmp() })).toEqual({})
  })

  // Why: an owner's stop and a red base are different reasons. Replacing the first with the second would
  // clear the owner's hold the moment the base went green.
  it('applies a red base without overwriting a hold it does not own', () => {
    const commonDir = tmp()
    writeHold({ root: commonDir, reason: 'the owner says stop', source: 'hermes' })
    const decision = evaluateBaseHealth({ base: BASE, verdict: redVerdict, lintVerdict: null })
    const applied = applyBaseHealth({ commonDir, root: commonDir, decision })
    expect(applied.retained).toBe(true)
    expect(applied.raised).toBe(true)
    expect(readHold({ root: commonDir })).toMatchObject({
      source: 'hermes',
      reason: 'the owner says stop'
    })
    expect(Object.keys(readRepairs({ commonDir }))).toEqual([decision.repair.key])
  })

  it('sets its own hold, and clears it when the base goes green', () => {
    const commonDir = tmp()
    applyBaseHealth({
      commonDir,
      root: commonDir,
      decision: evaluateBaseHealth({ base: BASE, verdict: redVerdict, lintVerdict: null })
    })
    expect(readHold({ root: commonDir })).toMatchObject({ active: true, source: HOLD_SOURCE })

    applyBaseHealth({
      commonDir,
      root: commonDir,
      decision: evaluateBaseHealth({
        base: BASE,
        verdict: greenVerdict,
        lintVerdict: { revision: BASE, allPassed: true }
      })
    })
    expect(readHold({ root: commonDir }).active).toBe(false)
  })

  // N10: the key is the red set and the ledger outlived the repair, so a base that went red, was fixed, and
  // went red again for the same reasons filed nothing the second time.
  it('files again after a repair, because green clears the ledger', () => {
    const commonDir = tmp()
    const red = evaluateBaseHealth({ base: BASE, verdict: redVerdict, lintVerdict: null })
    applyBaseHealth({ commonDir, root: commonDir, decision: red })
    expect(Object.keys(readRepairs({ commonDir }))).toEqual([red.repair.key])

    applyBaseHealth({
      commonDir,
      root: commonDir,
      decision: evaluateBaseHealth({
        base: BASE,
        verdict: greenVerdict,
        lintVerdict: { allPassed: true }
      })
    })
    expect(readRepairs({ commonDir })).toEqual({})

    const again = evaluateBaseHealth({
      base: BASE,
      verdict: redVerdict,
      lintVerdict: null,
      repairs: readRepairs({ commonDir })
    })
    expect(again.repair.raise).toBe(true)
  })

  // N12: only ENOENT is "no hold"; a hold this process cannot read is still a hold.
  it('fails closed when the hold path is unreadable for a reason other than absence', () => {
    const commonDir = tmp()
    mkdirSync(holdPath(commonDir), { recursive: true })
    expect(readHold({ root: commonDir })).toMatchObject({ active: true, source: 'unreadable' })
  })
})

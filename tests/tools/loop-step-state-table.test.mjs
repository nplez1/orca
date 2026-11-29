import { expect, it } from 'vitest'
import { STATE_TABLE, nextAction } from '../../local/lib/loop-state-table.mjs'

// bot-system-spec.md §4: "loop-step implements exactly this table". One test per row, and each fixture is
// hand-written here rather than derived from the row it tests — a case built from the row's own guard
// would pass whatever the guard said.
const HEAD = 'f'.repeat(40)

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value)) {
      deepFreeze(child)
    }
  }
  return value
}

/** The record §4's rows read; every field a row may consult, at its "nothing happened yet" value. */
function state(overrides = {}) {
  return deepFreeze({
    status: 'working',
    stage: 'fix',
    head: { sha: HEAD, reported: true, cheapChecks: 'pass' },
    verdict: null,
    gates: null,
    caps: { gateAttempts: 0, reviewRounds: 0, workerTurns: 0, workerStarts: 0, workerRetries: 0 },
    disposition: 'auto',
    claim: { taken: true },
    ci: null,
    base: { moved: false, conflict: false, conflictBases: [], conflictCount: 0 },
    worker: null,
    reviewer: { failures: 0 },
    issue: 'open',
    answer: null,
    hold: false,
    mergeHold: false,
    merged: false,
    baseRed: false,
    doneMeans: 'auto',
    changedFiles: [],
    ...overrides
  })
}

/** A verdict artifact as §6 stores it, with the coverage the loop computed for this head. */
function verdict(overrides = {}) {
  return {
    head: HEAD,
    rounds: 1,
    findings: [{ severity: 'MINOR', resolved: false, file: 'src/a.ts' }],
    coversHead: true,
    coveredHeads: [],
    ...overrides
  }
}

const finding = (severity, resolved = false) => ({ severity, resolved, file: 'src/a.ts' })

function worker(overrides = {}) {
  return {
    liveness: 'live',
    dead: false,
    silentMinutes: 0,
    livenessChecked: true,
    redispatches: 0,
    ask: null,
    ...overrides
  }
}

/** Row id → the state that must reach it. §4's rows, in §4's order. */
const CASES = {
  'planned-claim': state({ status: 'planned', stage: 'planned' }),
  'in-progress-cheap-fail': state({
    stage: 'fix',
    head: { sha: HEAD, reported: false, cheapChecks: 'fail', failing: ['pnpm tc'] }
  }),
  'in-progress-head-clean': state({ stage: 'fix' }),
  'review-findings-open': state({
    stage: 'review',
    verdict: verdict({ rounds: 1, findings: [finding('BLOCKER')] })
  }),
  'review-clean': state({ stage: 'review', verdict: verdict({ rounds: 1 }) }),
  'review-rounds-exhausted': state({
    stage: 'review',
    verdict: verdict({ rounds: 2, findings: [finding('SHOULD-FIX')] })
  }),
  'gates-pass': state({ stage: 'gates', gates: { verdict: 'pass' } }),
  'gates-fail-fixable': state({
    stage: 'gates',
    gates: {
      verdict: 'fail',
      fixable: true,
      baseRepro: 'does-not',
      failing: ['readme local links']
    },
    caps: { gateAttempts: 1, reviewRounds: 1, workerTurns: 1, workerStarts: 1, workerRetries: 0 }
  }),
  'gates-fail-base-repro': state({
    stage: 'gates',
    gates: { verdict: 'fail', fixable: false, baseRepro: 'reproduces' }
  }),
  'pr-open-ci-green': state({
    stage: 'pr-open',
    ci: 'green',
    verdict: verdict({ findings: [] })
  }),
  'pr-open-ci-red': state({ stage: 'pr-open', ci: 'red' }),
  'pr-open-base-moved': state({
    stage: 'pr-open',
    ci: 'pending',
    base: { moved: true, conflict: false, conflictCount: 0 }
  }),
  'pr-open-conflict-first': state({
    stage: 'pr-open',
    ci: 'green',
    base: { moved: false, conflict: true, conflictBases: [], conflictCount: 0 }
  }),
  'pr-open-conflict-second': state({
    stage: 'pr-open',
    base: { moved: true, conflict: true, conflictCount: 2 }
  }),
  'merging-merged': state({ stage: 'merging', merged: true, doneMeans: 'auto' }),
  'merged-base-red': state({ stage: 'merged', merged: true, baseRed: true }),
  'any-worker-stalled': state({ worker: worker({ silentMinutes: 25 }) }),
  'any-worker-asks-reversible': state({
    worker: worker({
      ask: {
        question: 'Which fixture?',
        reversible: true,
        inScope: true,
        recommended: true,
        answer: 'A'
      }
    })
  }),
  'any-worker-asks-irreversible': state({
    worker: worker({
      ask: {
        question: 'Drop the migration?',
        reversible: false,
        inScope: false,
        recommended: false
      }
    })
  }),
  'any-owner-answer': state({
    status: 'needs_you',
    stage: 'review',
    answer: { cause: 6, option: 'retry' }
  }),
  'any-hold': state({ hold: true }),
  'any-issue-closed': state({ issue: 'closed' })
}

/** What each row must decide, from §4's "Next state" and "Actor" columns. */
const EXPECTED = {
  'planned-claim': { act: 'record', status: 'working', stage: 'fix' },
  'in-progress-cheap-fail': { act: 'fix', status: 'working', stage: 'fix' },
  'in-progress-head-clean': { act: 'review', status: 'working', stage: 'review' },
  'review-findings-open': { act: 'fix', status: 'working', stage: 'fix' },
  'review-clean': { act: 'gates', status: 'working', stage: 'gates' },
  'review-rounds-exhausted': { act: 'stop', status: 'needs_you', stop: 1 },
  'gates-pass': { act: 'open-pr', status: 'working', stage: 'pr-open' },
  'gates-fail-fixable': { act: 'fix', status: 'working', stage: 'gates' },
  'gates-fail-base-repro': { act: 'wait-base-repair', status: 'waiting', stage: 'gates' },
  'pr-open-ci-green': { act: 'merge', status: 'working', stage: 'merging' },
  'pr-open-ci-red': { act: 'fix', status: 'working', stage: 'pr-open' },
  'pr-open-base-moved': { act: 'rebase', status: 'working', stage: 'pr-open' },
  'pr-open-conflict-first': { act: 'rebase', status: 'working', stage: 'pr-open' },
  'pr-open-conflict-second': { act: 'stop', status: 'needs_you', stop: 5 },
  'merging-merged': { act: 'done', status: 'done', stage: 'merged' },
  'merged-base-red': { act: 'base-red', status: null, hold: true },
  'any-worker-stalled': { act: 'dispatch', status: null },
  'any-worker-asks-reversible': { act: 'answer', status: null, assumptions: true },
  'any-worker-asks-irreversible': { act: 'stop', status: 'needs_you', stop: 9 },
  'any-owner-answer': { act: 'option', status: 'working' },
  'any-hold': { act: 'none', status: null },
  'any-issue-closed': { act: 'close', status: 'canceled' }
}

it('has one case and one expectation per row of §4', () => {
  expect(STATE_TABLE.map((row) => row.id).sort()).toEqual(Object.keys(CASES).sort())
  expect(STATE_TABLE.map((row) => row.id).sort()).toEqual(Object.keys(EXPECTED).sort())
  expect(STATE_TABLE).toHaveLength(22)
})

for (const row of STATE_TABLE) {
  it(`reaches §4's row \`${row.id}\` (${row.state} · ${row.event}) and does what it says`, () => {
    const decision = nextAction(CASES[row.id])
    expect(decision.row).toBe(row.id)
    expect(decision.actor).toBe(row.actor)
    for (const [field, value] of Object.entries(EXPECTED[row.id])) {
      expect(decision[field], `${row.id}.${field}`).toEqual(value)
    }
    expect(decision.note).toBeTruthy()
  })
}

it('decides the same next action for the same state, every time', () => {
  for (const [id, value] of Object.entries(CASES)) {
    expect(nextAction(value), id).toEqual(nextAction(value))
  }
})

it('reads state without writing to it', () => {
  // Every fixture is deep-frozen: a guard that mutated state would throw here rather than pass quietly.
  for (const [id, value] of Object.entries(CASES)) {
    expect(() => nextAction(value), id).not.toThrow()
  }
})

it('is total: a state no row matches is "nothing to do", not a throw', () => {
  expect(nextAction({})).toMatchObject({ row: null, act: 'none' })
  // Work that has reported nothing yet: no cheap-check verdict, no artifact, nothing to arm.
  const idle = state({
    status: 'waiting',
    stage: 'fix',
    head: { sha: HEAD, reported: false, cheapChecks: null }
  })
  expect(nextAction(idle)).toMatchObject({ row: null, act: 'none' })
})

it('lets a waiting item continue when its wait is what finished (§4: waiting on CI is the pr-open row)', () => {
  const waiting = state({
    status: 'waiting',
    stage: 'pr-open',
    ci: 'green',
    verdict: verdict({ findings: [] })
  })
  expect(nextAction(waiting)).toMatchObject({ row: 'pr-open-ci-green', act: 'merge' })
})

it('answers a different disposition from the same stage, which is the only row that branches', () => {
  const prOnly = state({
    stage: 'pr-open',
    ci: 'green',
    verdict: verdict({ findings: [] }),
    disposition: 'pr-only'
  })
  expect(nextAction(prOnly)).toMatchObject({
    row: 'pr-open-ci-green',
    act: 'close',
    status: 'done'
  })
  // An unrecorded disposition refuses to reach a merge at all (§5: it never defaults to auto).
  expect(nextAction(state({ ...prOnly, disposition: null })).row).toBeNull()
})

it('hands gates-pass to merge-if-ready only when the disposition is auto', () => {
  expect(nextAction(CASES['gates-pass']).also).toEqual(['hand off to merge-if-ready'])
  const prOnly = nextAction(
    state({ stage: 'gates', gates: { verdict: 'pass' }, disposition: 'pr-only' })
  )
  expect(prOnly.also).toEqual([])
})

it('lets the global hold outrank every other row, including a closed issue', () => {
  expect(nextAction(state({ hold: true, issue: 'closed' }))).toMatchObject({
    row: 'any-hold',
    act: 'none'
  })
  expect(nextAction(state({ hold: true, worker: worker({ silentMinutes: 90 }) }))).toMatchObject({
    row: 'any-hold',
    act: 'none'
  })
})

it("stops base-health's own repair too, because its hold is the one global flag", () => {
  // bot-state holds one flag (§4's "no transition" row), and base-health sets it: dispatch-guard refuses a
  // claim under it, so the repair waits for local/base-health.mjs --release-hold or a green base — which is
  // the state this row describes, not a narrower "merge hold".
  const repairFrozen = state({ stage: 'fix', hold: true, baseRed: true, merged: true })
  expect(nextAction(repairFrozen)).toMatchObject({ row: 'any-hold', act: 'none' })
})

it('keeps mergeHold a merge-only guard, for the caller that has no hold flag in hand', () => {
  // `mergeHold` is the merge row's own guard: it stops the merge and nothing else.
  const blocked = state({
    stage: 'review',
    mergeHold: true,
    verdict: verdict({ findings: [finding('BLOCKER')] })
  })
  expect(nextAction(blocked).act).toBe('fix')
  const green = state({
    stage: 'pr-open',
    ci: 'green',
    verdict: verdict({ findings: [] }),
    mergeHold: true
  })
  expect(nextAction(green)).toMatchObject({ row: null, act: 'none' })
})

it("keeps §4's state rows ahead of the stop fallback: a base-repro gate is a wait, not stop 3", () => {
  // Both fire on this state — cause 3's predicate holds — and §4's row is the narrower answer.
  expect(nextAction(CASES['gates-fail-base-repro']).act).toBe('wait-base-repair')
})

it('reaches a stop from a state no row describes (§7 is the fallback, not a second table)', () => {
  const decision = nextAction(state({ stage: 'gates', reviewer: { failures: 2 } }))
  expect(decision).toMatchObject({ row: 'stop-7', act: 'stop', stop: 7, status: 'needs_you' })
})

it('stops on a spent §10 budget before any row that would dispatch again', () => {
  // The gates row would otherwise take a third attempt, and the stall row a second dispatch.
  const spent = state({
    stage: 'gates',
    gates: { verdict: 'fail', fixable: true, baseRepro: 'does-not' },
    caps: { gateAttempts: 2, workerTurns: 0, workerStarts: 0, workerRetries: 0 }
  })
  expect(nextAction(spent)).toMatchObject({ act: 'stop', stop: 4 })
  const turnsSpent = state({
    worker: worker({ silentMinutes: 30 }),
    caps: { workerTurns: 8, workerStarts: 0, gateAttempts: 0, workerRetries: 0 }
  })
  expect(nextAction(turnsSpent)).toMatchObject({ act: 'stop', stop: 4 })
})

it('never lets an earlier cause mask the second conflict or the exhausted review', () => {
  // A spent budget is cause 4, and the conflict row must still be the one that fires (§4 names stop 5).
  const conflict = state({
    stage: 'pr-open',
    base: { moved: true, conflict: true, conflictCount: 2 },
    caps: { gateAttempts: 2, gatesStillRed: true, workerTurns: 0, workerStarts: 0 }
  })
  expect(nextAction(conflict)).toMatchObject({ row: 'pr-open-conflict-second', stop: 5 })
})

it('keeps the PR rows mutually exclusive: a moved base rebases before it merges or fixes', () => {
  const greenButMoved = state({
    stage: 'pr-open',
    ci: 'green',
    verdict: verdict({ findings: [] }),
    base: { moved: true, conflict: false, conflictCount: 0 }
  })
  expect(nextAction(greenButMoved)).toMatchObject({ row: 'pr-open-base-moved', act: 'rebase' })
  const redButMoved = state({
    stage: 'pr-open',
    ci: 'red',
    base: { moved: true, conflict: false, conflictCount: 0 }
  })
  expect(nextAction(redButMoved)).toMatchObject({ row: 'pr-open-base-moved' })
})

it('closes a merged item as done even after "closes #n" closed its issue', () => {
  // §4's merged row and its issue-closed row both apply; the merge is the fact, the closure is expected.
  const merged = state({ stage: 'merged', merged: true, issue: 'closed', doneMeans: 'auto' })
  expect(nextAction(merged)).toMatchObject({ row: 'merging-merged', act: 'done', status: 'done' })
})

it("names the owner answer's option action, and a re-evaluation after it", () => {
  const retry = nextAction(state({ status: 'needs_you', answer: { cause: 6, option: 'retry' } }))
  expect(retry).toMatchObject({ act: 'option', status: 'working' })
  expect(retry.option).toMatchObject({ act: 'dispatch', spec: 'retry' })
  expect(retry.recheck).toEqual(['re-evaluate the item after the option action'])

  const abandon = nextAction(
    state({ status: 'needs_you', answer: { cause: 1, option: 'abandon' } })
  )
  expect(abandon.status).toBe('canceled')
  expect(abandon.reason).toContain('abandon')
})

it('stops spend on an unanswered needs-you item, whatever stage it reached (§7)', () => {
  // An open question with a red gate and a stalled worker would otherwise dispatch two more workers.
  const asked = state({
    status: 'needs_you',
    stage: 'gates',
    gates: { verdict: 'fail', fixable: true, baseRepro: 'does-not' },
    worker: worker({ silentMinutes: 90 })
  })
  expect(nextAction(asked)).toMatchObject({ row: null, act: 'none' })
  // An answer still moves it, because that is what ends the question.
  expect(nextAction({ ...asked, answer: { cause: 6, option: 'retry' } }).act).toBe('option')
})

it('carries no model in the decision path: the decision is computed, not generated', () => {
  const decision = nextAction(CASES['review-findings-open'])
  expect(decision).not.toBeInstanceOf(Promise)
  expect(Object.keys(decision).sort()).toEqual([
    'act',
    'actor',
    'also',
    'assumptions',
    'hold',
    'note',
    'option',
    'reason',
    'recheck',
    'row',
    'stage',
    'status',
    'stop',
    'wait'
  ])
  expect(nextAction.constructor.name).toBe('Function')
})

it('keeps every row one row of §4: a state or "any", an event, an actor, and one action', () => {
  const ids = STATE_TABLE.map((row) => row.id)
  expect(new Set(ids).size).toBe(ids.length)
  for (const row of STATE_TABLE) {
    expect(['state', 'any'], row.id).toContain(row.scope)
    expect(row.event, row.id).toBeTruthy()
    expect(row.actor, row.id).toBeTruthy()
    expect(typeof row.guard, row.id).toBe('function')
    expect(typeof row.note, row.id).toBe('function')
    expect(typeof row.act === 'function' || typeof row.act === 'string', row.id).toBe(true)
    if (row.scope === 'any') {
      expect(Number.isInteger(row.priority), row.id).toBe(true)
    }
  }
  // §4 says a stop row is raise-stop's, and every one of them names a §7 cause.
  for (const row of STATE_TABLE.filter((entry) => entry.act === 'stop')) {
    expect([1, 5, 9], row.id).toContain(row.stop)
  }
})

// The four answers. Fixtures are failure identities, because that is exactly what the comparison reads:
// a failure's text changes between runs, and `file › test` is the identity that survives.

import { describe, expect, it } from 'vitest'
import {
  DECISIONS,
  PARKS_ITEM,
  compareFailureIdentities,
  emptyEvidence,
  evidenceFromCases,
  evidenceFromVerdict,
  identity
} from '../../local/base-repro.mjs'

const failure = (file, test) => ({ file, test, detail: 'boom' })
const evidence = (failures, passes = []) =>
  evidenceFromCases(
    {
      failures: failures.map(([file, test]) => failure(file, test)),
      passes: passes.map(([file, test]) => ({ file, test }))
    },
    { source: 'fixture' }
  )

describe('failure identity', () => {
  it('is the file and the test, and survives a changed message', () => {
    expect(identity(failure('src/a.test.ts', 'adds'))).toBe('src/a.test.ts › adds')
    expect(identity({ ...failure('src/a.test.ts', 'adds'), detail: 'another cause' })).toBe(
      'src/a.test.ts › adds'
    )
  })
})

describe('reproduces / does-not / flaky / could-not-run', () => {
  const head = evidence([
    ['src/a.test.ts', 'adds'],
    ['src/b.test.ts', 'subtracts']
  ])

  it('reproduces when every failing identity fails on the base too, and parks the item', () => {
    const decision = compareFailureIdentities({
      head,
      base: evidence([
        ['src/a.test.ts', 'adds'],
        ['src/b.test.ts', 'subtracts']
      ])
    })
    expect(decision.decision).toBe('reproduces')
    expect(decision.parks).toBe(true)
    expect(decision.reproduced).toHaveLength(2)
  })

  it('does not reproduce when none of them fails on the base', () => {
    const decision = compareFailureIdentities({
      head,
      base: evidence([['src/c.test.ts', 'unrelated']])
    })
    expect(decision.decision).toBe('does-not')
    expect(decision.parks).toBe(false)
    expect(decision.branchOwn).toEqual(['src/a.test.ts › adds', 'src/b.test.ts › subtracts'])
  })

  // Why the same identity failing and passing is not a reproduction: an intermittent test is a different
  // problem, and parking the item on it hides the flake.
  it('calls a test that both failed and passed on the base flaky, not reproduced', () => {
    const decision = compareFailureIdentities({
      head: evidence([['src/a.test.ts', 'adds']]),
      base: evidence([['src/a.test.ts', 'adds']], [['src/a.test.ts', 'adds']])
    })
    expect(decision.decision).toBe('flaky')
    expect(decision.parks).toBe(false)
    expect(decision.flaky).toEqual(['src/a.test.ts › adds'])
  })

  it('calls a mixed set flaky, so a branch’s own breakage is never parked as a base repair', () => {
    const decision = compareFailureIdentities({
      head,
      base: evidence([['src/a.test.ts', 'adds']])
    })
    expect(decision.decision).toBe('flaky')
    expect(decision.reproduced).toEqual(['src/a.test.ts › adds'])
    expect(decision.branchOwn).toEqual(['src/b.test.ts › subtracts'])
  })

  it('answers could-not-run when either side cannot speak', () => {
    expect(
      compareFailureIdentities({ head, base: emptyEvidence('x', 'no verdict') }).decision
    ).toBe('could-not-run')
    expect(
      compareFailureIdentities({
        head: emptyEvidence('h', 'the run ended as "timed-out"'),
        base: evidence([])
      }).reason
    ).toMatch(/timed-out/)
    // A head with no failing identity is a contradiction, not a reproduction.
    expect(compareFailureIdentities({ head: evidence([]), base: evidence([]) }).decision).toBe(
      'could-not-run'
    )
    expect(compareFailureIdentities({}).decision).toBe('could-not-run')
  })

  it('exposes only the documented answers, and parks on exactly one of them', () => {
    expect(DECISIONS).toEqual(['reproduces', 'does-not', 'flaky', 'could-not-run'])
    expect([...PARKS_ITEM]).toEqual(['reproduces'])
  })
})

describe('reading a recorded gate verdict as evidence', () => {
  it('takes the blocking set and the allowlisted reds as failures', () => {
    const evidenceFromGate = evidenceFromVerdict(
      {
        unexpected: [failure('src/a.test.ts', 'adds')],
        known: [{ failure: failure('src/b.test.ts', 'known red'), entry: {} }],
        flaky: [failure('src/c.test.ts', 'flaky one')]
      },
      { source: 'verdict:abc' }
    )
    expect([...evidenceFromGate.failed].sort()).toEqual([
      'src/a.test.ts › adds',
      'src/b.test.ts › known red',
      'src/c.test.ts › flaky one'
    ])
    // Why both: the gate's `flaky` is a case that failed the suite and passed its isolated re-run.
    expect([...evidenceFromGate.passed]).toEqual(['src/c.test.ts › flaky one'])
    expect(evidenceFromGate.complete).toBe(true)
  })

  it('is incomplete when no verdict was recorded', () => {
    expect(evidenceFromVerdict(null, { source: 'none' })).toMatchObject({
      complete: false,
      problem: expect.stringContaining('no verdict')
    })
  })

  // Why the head excludes the allowlisted reds: on a machine with known reds, counting them as head failures
  // made every real branch defect a "mixed set" and answered flaky for ever.
  it('drops the allowlisted reds for the head and keeps them for the base', () => {
    const verdict = {
      unexpected: [failure('src/a.test.ts', 'branch defect')],
      known: [{ failure: failure('src/b.test.ts', 'known red'), entry: {} }],
      flaky: []
    }
    expect([
      ...evidenceFromVerdict(verdict, { source: 'head', includeKnown: false }).failed
    ]).toEqual(['src/a.test.ts › branch defect'])
    expect([...evidenceFromVerdict(verdict, { source: 'base' }).failed]).toHaveLength(2)
  })
})

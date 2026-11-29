import { expect, it } from 'vitest'
import { ASK_MAX, RECORD_FENCE, setLineProblems } from '../../local/lib/bot-status-mail.mjs'
import {
  MAX_GATE_ATTEMPTS,
  MAX_WORKER_STARTS_PER_DAY,
  MAX_WORKER_TURNS,
  MODELLED_CAUSES,
  SHELF_BOT,
  STOP_CAUSES,
  actionFor,
  budgetExhausted,
  causeFires,
  coveredDelta,
  openFindings,
  stopCause,
  stopCauseFor,
  stopMail,
  stopOptions,
  verdictCovers
} from '../../local/lib/stop-causes.mjs'
import { contextFor, evidenceProblem, firstLine, raiseStop } from '../../local/raise-stop.mjs'

// §7: nine stops. Only causes 2 and 9 need a model to raise; the rest are predicates over recorded state.
const HEAD = 'a'.repeat(40)

function state(overrides = {}) {
  return {
    stage: 'review',
    head: { sha: HEAD },
    verdict: null,
    gates: null,
    caps: { gateAttempts: 0, workerTurns: 0, workerStarts: 0, workerRetries: 0 },
    base: { conflictCount: 0 },
    worker: { liveness: 'live', dead: false, ask: null },
    reviewer: { failures: 0 },
    issue: 'open',
    ...overrides
  }
}

it("names §7's nine causes, in order, with the evidence each requires", () => {
  expect(STOP_CAUSES.map((row) => row.id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9])
  for (const row of STOP_CAUSES) {
    expect(row.cause, String(row.id)).toBeTruthy()
    expect(row.evidence, String(row.id)).toBeTruthy()
  }
  expect([...MODELLED_CAUSES].sort()).toEqual([2, 9])
})

it('cause 1 fires only after two rounds with non-minor findings still open on the covered head', () => {
  const oneRound = state({
    verdict: { head: HEAD, rounds: 1, coversHead: true, findings: [{ severity: 'SHOULD-FIX' }] }
  })
  expect(stopCauseFor(oneRound)).toBeNull()
  const twoRounds = state({
    verdict: {
      head: HEAD,
      rounds: 2,
      coversHead: true,
      findings: [{ severity: 'SHOULD-FIX', resolved: false }]
    }
  })
  expect(stopCauseFor(twoRounds)).toBe(1)
  // A stale verdict covers nothing, so its findings are not open findings (§6).
  expect(
    stopCauseFor(
      state({
        verdict: {
          head: HEAD,
          rounds: 2,
          coversHead: false,
          findings: [{ severity: 'SHOULD-FIX' }]
        }
      })
    )
  ).toBeNull()
  // A resolved finding, or one only MINOR/NIT, is not a reason to stop (§6).
  expect(
    stopCauseFor(
      state({
        verdict: {
          head: HEAD,
          rounds: 2,
          coversHead: true,
          findings: [{ severity: 'SHOULD-FIX', resolved: true }]
        }
      })
    )
  ).toBeNull()
  expect(
    stopCauseFor(
      state({
        verdict: {
          head: HEAD,
          rounds: 2,
          coversHead: true,
          findings: [{ severity: 'MINOR', resolved: false }]
        }
      })
    )
  ).toBeNull()
})

it("cause 2 is never inferred from state: §7 makes an agent's report its only evidence", () => {
  expect(stopCause(2).detect).toBeNull()
  expect(stopCauseFor(state({ gates: { verdict: 'fail', baseRepro: 'does-not' } }))).not.toBe(2)
})

it('cause 3 fires on base-repro saying reproduces, and on nothing else', () => {
  expect(stopCauseFor(state({ gates: { verdict: 'fail', baseRepro: 'reproduces' } }))).toBe(3)
  for (const verdict of ['does-not', 'flaky', 'could-not-run', null]) {
    expect(stopCauseFor(state({ gates: { verdict: 'fail', baseRepro: verdict } }))).toBeNull()
  }
})

it('cause 4 fires on each §10 budget, and names which one is spent', () => {
  expect(budgetExhausted(state({ caps: { gateAttempts: MAX_GATE_ATTEMPTS - 1 } }))).toBeNull()
  expect(
    budgetExhausted(
      state({ caps: { gateAttempts: MAX_GATE_ATTEMPTS }, gates: { verdict: 'fail' } })
    )
  ).toBe('gate attempts')
  expect(budgetExhausted(state({ caps: { workerTurns: MAX_WORKER_TURNS } }))).toBe('worker turns')
  expect(budgetExhausted(state({ caps: { workerStarts: MAX_WORKER_STARTS_PER_DAY } }))).toBe(
    'worker starts today'
  )
  expect(stopCauseFor(state({ caps: { workerTurns: MAX_WORKER_TURNS } }))).toBe(4)
})

it('cause 5 fires on the second textual conflict, not the first', () => {
  expect(stopCauseFor(state({ base: { conflictCount: 1 } }))).toBeNull()
  expect(stopCauseFor(state({ base: { conflictCount: 2 } }))).toBe(5)
})

it('cause 6 fires on a worker the record and the host agree is over', () => {
  expect(stopCauseFor(state({ worker: { dead: true, liveness: 'exited' } }))).toBe(6)
  // `live | exited | unverifiable` is the host's whole vocabulary: there is no `dead` verdict to read.
  expect(
    stopCauseFor(state({ worker: { dead: false, liveness: 'unverifiable', silentMinutes: 90 } }))
  ).toBeNull()
  expect(stopCauseFor(state({ worker: { dead: false, liveness: 'waiting' } }))).toBeNull()
})

it('cause 7 fires on the second reviewer failure', () => {
  expect(stopCauseFor(state({ reviewer: { failures: 1 } }))).toBeNull()
  expect(stopCauseFor(state({ reviewer: { failures: 2 } }))).toBe(7)
})

it('cause 8 fires when the issue left the pipeline', () => {
  expect(stopCauseFor(state({ issue: 'closed' }))).toBe(8)
  expect(stopCauseFor(state({ issue: 'unlabelled' }))).toBe(8)
  expect(stopCauseFor(state({ issue: 'open' }))).toBeNull()
})

it('cause 9 is never inferred from state either', () => {
  expect(stopCause(9).detect).toBeNull()
  expect(
    stopCauseFor(
      state({ worker: { dead: false, ask: { question: 'Drop it?', reversible: false } } })
    )
  ).toBeNull()
})

it('lets a row ask about its own cause without an earlier cause masking it', () => {
  // §4's conflict row is stop 5; a spent budget (cause 4) must not answer for it.
  const both = state({ base: { conflictCount: 2 }, caps: { workerTurns: MAX_WORKER_TURNS } })
  expect(stopCauseFor(both)).toBe(4)
  expect(causeFires(5, both)).toBe(true)
  expect(causeFires(4, both)).toBe(true)
})

it('a modelled cause cannot be raised without the report it requires', () => {
  expect(evidenceProblem({ cause: 2, evidence: [] })).toContain('needs the report as --evidence')
  expect(evidenceProblem({ cause: 9, evidence: [] })).toContain('needs the report as --evidence')
  expect(evidenceProblem({ cause: 2, evidence: ['I could not: the API has no hook'] })).toBeNull()
  // §7 lists evidence for every cause, so an explicitly raised predicate cause needs its evidence too.
  expect(evidenceProblem({ cause: 3, evidence: [] })).toContain('requires its evidence')
  expect(evidenceProblem({ cause: 3, evidence: ['base-repro: reproduces'] })).toBeNull()
})

it('carries a fixed option set per cause, each option an action rather than prose', () => {
  expect(stopOptions(1).map((option) => option.label)).toEqual([
    'One more round',
    'Reshape',
    'Merge with the finding',
    'Abandon'
  ])
  for (const row of STOP_CAUSES) {
    expect(row.options.length, String(row.id)).toBeGreaterThanOrEqual(2)
    for (const option of row.options) {
      expect(typeof option.action.act, `${row.id}/${option.key}`).toBe('string')
      expect(actionFor(row.id, option.key)).toEqual(option.action)
      // Every option that closes the item says how it closes it: §5 needs a reason for canceled.
      if (option.action.act === 'abandon') {
        expect(option.action.status, `${row.id}/${option.key}`).toBe('canceled')
        expect(option.action.reason, `${row.id}/${option.key}`).toBeTruthy()
      }
    }
    expect(actionFor(row.id, 'no-such-option')).toBeNull()
  }
})

it("keeps every ask pasteable, because the record line is the bot's own write", () => {
  for (const row of STOP_CAUSES) {
    expect(row.ask.length, String(row.id)).toBeLessThanOrEqual(ASK_MAX)
    expect(row.ask.endsWith('?'), String(row.id)).toBe(true)
    expect(
      setLineProblems({
        status: 'needs_you',
        comment: row.cause,
        ask: row.ask,
        options: row.options
      }),
      String(row.id)
    ).toEqual([])
  }
})

it('mails the stop as one status finding with both writes the bot records verbatim', () => {
  const mail = stopMail({
    id: 1,
    number: 12,
    expectedVersion: 7,
    context: 'two rounds, findings open',
    evidence: ['R2 on 3f2a1b9c: 2 SHOULD-FIX open']
  })
  expect(mail.subject).toBe('Stop 1: non-minor findings open after 2 rounds')
  expect(mail.body).toContain(`\`\`\`${RECORD_FENCE}`)
  expect(mail.record).toContain('bot item set 12 --expected-version 7 --status needs-you')
  expect(mail.record).toContain(`--ask '${stopCause(1).ask}'`)
  for (const option of stopOptions(1)) {
    expect(mail.record).toContain(option.label)
  }
  // §7: the decision belongs on Hermes's shelf, carrying the work item's id.
  expect(mail.shelfRecord).toContain(`--for bot:${SHELF_BOT}`)
  expect(mail.shelfRecord).toContain('#12')
  // `bot item add` takes no --ask and no --status needs-you, so the shelf line asks for neither.
  expect(mail.shelfRecord).not.toContain('--ask')
  expect(mail.shelfRecord).not.toContain('--status')
  expect(mail.body).toContain('R2 on 3f2a1b9c: 2 SHOULD-FIX open')
  expect(mail.body).toContain('Nothing merges')
})

it('marks a recommendation only when the caller supplies one', () => {
  const plain = stopMail({ id: 4, number: 3, context: 'two gate attempts spent' })
  expect(plain.record).not.toContain('--recommended')
  const marked = stopMail({ id: 4, number: 3, context: 'two gate attempts spent', recommended: 2 })
  expect(marked.record).toContain('--recommended 2')
})

it('fills the context line from the cause when the caller gave none', () => {
  expect(contextFor({ cause: 5 })).toContain('textual conflict, second time')
  expect(contextFor({ cause: 5, context: 'CONFLICTING twice on #47193' })).toBe(
    'CONFLICTING twice on #47193'
  )
})

it('raises the stop the caller asked for, to the bot that owns the item', () => {
  const raised = raiseStop({
    cause: 6,
    item: 9,
    context: 'worker died at 12:40',
    evidence: ['no heartbeat for 40 min']
  })
  expect(raised.cause).toBe(6)
  expect(raised.to).toBe('workflow-monitor')
  expect(raised.mail.record).toContain('bot item set 9')
  expect(raised.mail.body).toContain('no heartbeat for 40 min')
})

it('reads an evidence report as its first non-empty line', () => {
  expect(firstLine('\n\n<h1 align="center">\n')).toBe('<h1 align="center">')
  expect(firstLine('  the API has no hook  \nand more')).toBe('the API has no hook')
})

it("judges a verdict's coverage the way §6 does: a covered delta, never a fresh head, never a guess", () => {
  const verdict = {
    head: HEAD,
    rounds: 1,
    findings: [
      { severity: 'MINOR', file: 'src/a.ts' },
      { severity: 'NIT', file: 'src/b.ts' }
    ]
  }
  expect(verdictCovers(verdict, HEAD)).toBe(true)
  expect(verdictCovers(verdict, 'b'.repeat(40))).toBe(false)
  expect(verdictCovers({ ...verdict, coveredHeads: ['b'.repeat(40)] }, 'b'.repeat(40))).toBe(true)
  // Only the files of its MINOR/NIT findings are a covered delta; anything else voids the verdict.
  expect(coveredDelta(verdict, ['src/a.ts', 'src/b.ts'])).toBe(true)
  expect(coveredDelta(verdict, ['src/main/git.ts'])).toBe(false)
  expect(coveredDelta(verdict, [])).toBe(true)
  // An unreadable change list is not "nothing changed".
  expect(coveredDelta(verdict, null)).toBe(false)
})

it('treats an unresolved finding as open, and a resolved one as addressed', () => {
  expect(openFindings({ findings: [{ severity: 'BLOCKER' }] })).toHaveLength(1)
  expect(openFindings({ findings: [{ severity: 'BLOCKER', resolved: true }] })).toHaveLength(0)
  expect(openFindings({ findings: [{ severity: 'NIT', resolved: false }] })).toHaveLength(0)
  expect(openFindings(null)).toHaveLength(0)
})

// bot-system-spec.md §4 — the item lifecycle — as a table.
//
// Why a table and not a chain of ifs: the spec says `loop-step` implements exactly this table, so the
// table is the contract and the code that walks it must not be able to drift from it. Every row here is
// one row of §4, in §4's order, and `nextAction` is a total function of recorded state: same state, same
// next action, no model anywhere in the path (§4's own claim — no row needs one except those routed to
// `needs-you` with a judgement cause).
//
// Two spaces are easy to confuse and are kept apart deliberately:
//
//   status  the bot item's own status — planned, working (the tab's "In progress"), waiting, needs_you,
//           done, canceled. This is what a write records, and it is all an item carries.
//   stage   where the loop is — planned, fix, review, gates, pr-open, merging, merged. §6 says the
//           review artifact is stored by SHA beside the gate markers, and §4's own rows are stages, so
//           the stage is derived from those markers rather than stored on the item.
//
// `nextAction` returns what loop-step may do, never what it recorded: a botless script cannot write an
// item (§3 fact 1), so the decision carries the status a bot should record and the mail builder turns it
// into one pasteable line.
//
// Precedence is a property of the table, not of array order. Cross-cutting rows are evaluated first, in
// `priority` order, because §4's "global hold" row says nothing transitions while it is set; a spent §10
// budget is evaluated next, because a stop is what an exhausted cap means and a dispatching row must not
// outrun it; then §4's stage rows; then §7's remaining predicates.

import {
  MAX_GATE_ATTEMPTS,
  MAX_REVIEW_ROUNDS,
  actionFor,
  causeFires,
  openFindings,
  stopCause,
  stopCauseFor
} from './stop-causes.mjs'

/** §10's worker-silence knob, in one place: `deadline-scan` imports it rather than restating the number. */
export const WORKER_SILENCE_MINUTES = 20

export const STATE_TABLE = [
  {
    id: 'planned-claim',
    scope: 'state',
    state: 'planned',
    event: 'claim taken',
    actor: 'dispatch-guard',
    act: 'record',
    status: 'working',
    stage: 'fix',
    guard: (s) => s.status === 'planned' && s.claim?.taken === true,
    note: () => 'the claim is taken, so the fix stage owns the branch'
  },
  {
    id: 'in-progress-cheap-fail',
    scope: 'state',
    state: 'in-progress',
    event: 'cheap checks fail',
    actor: 'loop-step',
    act: 'fix',
    status: 'working',
    stage: 'fix',
    spends: true,
    guard: (s) =>
      s.status === 'working' &&
      (s.stage === 'fix' || s.stage === 'planned') &&
      s.head?.cheapChecks === 'fail',
    note: (s) =>
      `cheap checks failed on ${shortHead(s.head)}: ${(s.head?.failing ?? []).join(', ') || 'see the run'}`
  },
  {
    id: 'in-progress-head-clean',
    scope: 'state',
    state: 'in-progress',
    event: 'head reported, cheap checks pass',
    actor: 'loop-step',
    act: 'review',
    status: 'working',
    stage: 'review',
    spends: true,
    guard: (s) =>
      s.status === 'working' &&
      (s.stage === 'fix' || s.stage === 'planned') &&
      s.head?.reported === true &&
      s.head?.cheapChecks === 'pass',
    note: (s) => `head ${shortHead(s.head)} is reported and its cheap checks pass; review it`
  },
  {
    id: 'review-findings-open',
    scope: 'state',
    state: 'review-N',
    event: 'verdict with open non-minor findings',
    actor: 'loop-step',
    act: 'fix',
    status: 'working',
    stage: 'fix',
    spends: true,
    guard: (s) =>
      s.stage === 'review' &&
      s.verdict?.coversHead === true &&
      openFindings(s.verdict).length > 0 &&
      (s.verdict?.rounds ?? 0) < MAX_REVIEW_ROUNDS,
    note: (s) =>
      `${openFindings(s.verdict).length} non-minor finding(s) open after round ${String(s.verdict?.rounds)}; fix in the same session`
  },
  {
    id: 'review-clean',
    scope: 'state',
    state: 'review-N',
    event: 'verdict clean',
    actor: 'loop-step',
    act: 'gates',
    status: 'working',
    stage: 'gates',
    guard: (s) =>
      s.stage === 'review' &&
      s.verdict?.coversHead === true &&
      openFindings(s.verdict).length === 0,
    note: (s) =>
      `round ${String(s.verdict?.rounds)} is clean on ${shortHead(s.head)}; run the PR gates`
  },
  {
    id: 'review-rounds-exhausted',
    scope: 'state',
    state: 'review-N',
    event: '2 rounds done, non-minor still open',
    actor: 'raise-stop',
    act: 'stop',
    stop: 1,
    status: 'needs_you',
    guard: (s) => s.stage === 'review' && causeFires(1, s),
    note: () => 'two rounds are done and non-minor findings are still open'
  },
  {
    id: 'gates-pass',
    scope: 'state',
    state: 'gates',
    event: 'pass',
    actor: 'loop-step',
    act: 'open-pr',
    status: 'working',
    stage: 'pr-open',
    spends: true,
    guard: (s) => s.stage === 'gates' && s.gates?.verdict === 'pass',
    // §4: pr-open, or `merging` directly when the disposition is `auto` — same PR, handed on.
    also: (s) => (s.disposition === 'auto' ? ['hand off to merge-if-ready'] : []),
    note: () => 'the gates are green; open the PR with local/open-pr.mjs'
  },
  {
    id: 'gates-fail-fixable',
    scope: 'state',
    state: 'gates',
    event: 'fail, fixable',
    actor: 'loop-step',
    act: 'fix',
    status: 'working',
    stage: 'gates',
    spends: true,
    guard: (s) =>
      s.stage === 'gates' &&
      s.gates?.verdict === 'fail' &&
      s.gates?.fixable === true &&
      s.gates?.baseRepro !== 'reproduces' &&
      (s.caps?.gateAttempts ?? 0) < MAX_GATE_ATTEMPTS,
    note: (s) =>
      `gate attempt ${String((s.caps?.gateAttempts ?? 0) + 1)} of ${String(MAX_GATE_ATTEMPTS)}: ${(s.gates?.failing ?? []).join(', ') || s.gates?.problem || 'see the gate'}`
  },
  {
    id: 'gates-fail-base-repro',
    scope: 'state',
    state: 'gates',
    event: 'fail, reproduces on base',
    actor: 'base-repro',
    act: 'wait-base-repair',
    status: 'waiting',
    stage: 'gates',
    guard: (s) => s.stage === 'gates' && s.gates?.baseRepro === 'reproduces',
    wait: () => 'the base repair; base-health re-runs the failing identity',
    note: () => 'the failure reproduces on the base, so the branch cannot fix it'
  },
  {
    id: 'pr-open-ci-green',
    scope: 'state',
    state: 'pr-open',
    event: 'CI green, verdict covers the head',
    actor: 'merge-if-ready',
    act: (s) => (s.disposition === 'auto' ? 'merge' : 'close'),
    spends: true,
    status: (s) => (s.disposition === 'auto' ? 'working' : 'done'),
    stage: (s) => (s.disposition === 'auto' ? 'merging' : 'pr-open'),
    guard: (s) =>
      s.stage === 'pr-open' &&
      s.ci === 'green' &&
      s.verdict?.coversHead === true &&
      s.mergeHold !== true &&
      s.base?.moved !== true &&
      s.base?.conflict !== true &&
      (s.base?.conflictCount ?? 0) < 2 &&
      (s.disposition === 'auto' || s.disposition === 'pr-only'),
    note: (s) =>
      s.disposition === 'auto'
        ? 'CI is green and the verdict covers the head; merge-if-ready may merge'
        : 'pr-only: the PR is green and reviewed, and it stays unmerged'
  },
  {
    id: 'pr-open-ci-red',
    scope: 'state',
    state: 'pr-open',
    event: 'CI red',
    actor: 'loop-step',
    act: 'fix',
    status: 'working',
    stage: 'pr-open',
    spends: true,
    guard: (s) => s.stage === 'pr-open' && s.ci === 'red' && s.base?.moved !== true,
    note: (s) =>
      `CI is red on ${shortHead(s.head)}${(s.ciFailing ?? []).length > 0 ? `: ${s.ciFailing.join(', ')}` : ''}`
  },
  {
    id: 'pr-open-base-moved',
    scope: 'state',
    state: 'pr-open',
    event: 'base moved, no textual conflict',
    actor: 'merge-lock',
    act: 'rebase',
    status: 'working',
    stage: 'pr-open',
    spends: true,
    recheck: ['gates', 'review-coverage'],
    guard: (s) =>
      s.stage === 'pr-open' &&
      s.base?.moved === true &&
      s.base?.conflict !== true &&
      (s.base?.conflictCount ?? 0) < 2,
    note: () =>
      'the base moved; rebase by script, re-run the gates, keep the verdict iff range-diff is empty'
  },
  {
    id: 'pr-open-conflict-first',
    scope: 'state',
    state: 'pr-open',
    event: 'textual conflict on a base not yet counted',
    actor: 'merge-lock',
    act: 'rebase',
    status: 'working',
    stage: 'pr-open',
    spends: true,
    recheck: ['gates', 'review-coverage'],
    /**
     * Why this row exists: cause 5 counts *bases* a conflict was logged against, and only an act logs one. With
     * no first-conflict row a DIRTY PR matched nothing — green or pending CI, both the merge and the rebase rows
     * exclude a conflict — so the count never left zero and stop 5 was unreachable. The base test keeps a rebase
     * that left the same conflict in place from firing again on the same base.
     */
    guard: (s) =>
      s.stage === 'pr-open' &&
      s.base?.conflict === true &&
      (s.base?.conflictCount ?? 0) < 2 &&
      !(s.base?.conflictBases ?? []).includes(String(s.base?.baseRefOid ?? 'unknown')),
    note: () =>
      'the PR is CONFLICTING; rebase by script, then re-run the gates and the review coverage'
  },
  {
    id: 'pr-open-conflict-second',
    scope: 'state',
    state: 'pr-open',
    event: 'textual conflict, second time',
    actor: 'raise-stop',
    act: 'stop',
    stop: 5,
    status: 'needs_you',
    stage: 'pr-open',
    // Cause 5's own predicate, so a spent budget or an earlier cause cannot mask the conflict.
    guard: (s) => s.stage === 'pr-open' && causeFires(5, s),
    note: () => 'the PR is CONFLICTING a second time'
  },
  {
    id: 'merging-merged',
    scope: 'state',
    state: 'merging',
    event: 'merged',
    actor: 'loop-step',
    act: 'done',
    status: 'done',
    stage: 'merged',
    // `stageOf` reports a merged PR as `merged`, so both stages mean "the merge happened" — but a base that
    // went red afterwards is §4's next row, not this one.
    guard: (s) =>
      (s.stage === 'merging' || s.stage === 'merged') && s.merged === true && s.baseRed !== true,
    note: (s) => `merged, and its doneMeans is met: ${s.doneMeans ?? '(none recorded)'}`
  },
  {
    id: 'merged-base-red',
    scope: 'state',
    state: 'merged',
    event: 'base goes red',
    actor: 'base-health',
    act: 'base-red',
    status: null,
    stage: 'merged',
    hold: true,
    guard: (s) => s.stage === 'merged' && s.baseRed === true && s.merged === true,
    note: () =>
      'the base went red after this merged: a repair finding on the monitor, and the one hold flag set — the repair waits for the base to go green, since a `--release-hold` only opens a window until the next base-health tick on the still-red base sets it again'
  },
  {
    id: 'any-worker-stalled',
    scope: 'any',
    priority: 60,
    state: 'any',
    event: 'worker silent past deadline',
    actor: 'deadline-scan',
    act: 'dispatch',
    status: null,
    guard: (s) =>
      Boolean(s.worker) &&
      s.worker?.finished !== true &&
      !s.worker?.ask &&
      s.worker?.dead !== true &&
      s.worker?.liveness !== 'waiting' &&
      typeof s.worker?.silentMinutes === 'number' &&
      s.worker.silentMinutes > WORKER_SILENCE_MINUTES &&
      s.worker?.livenessChecked === true &&
      (s.worker?.redispatches ?? 0) < 1,
    // §4 asks for "a terminal liveness check and a confirmed stop" before the one re-dispatch, so the act
    // stops the worker first (`local/loop-step.mjs` actOn) and only then starts its replacement.
    spends: true,
    note: (s) =>
      `worker silent ${String(s.worker?.silentMinutes)} min with liveness read; stop it, then re-dispatch once (§4)`
  },
  {
    id: 'any-worker-asks-reversible',
    scope: 'any',
    priority: 40,
    state: 'any',
    event: 'worker asks, reversible + in scope + recommended',
    actor: 'the session',
    act: 'answer',
    status: null,
    assumptions: true,
    guard: (s) => isBenignAsk(s.worker?.ask),
    note: (s) => `answered from the plan: ${s.worker?.ask?.answer ?? '(no answer recorded)'}`
  },
  {
    id: 'any-worker-asks-irreversible',
    scope: 'any',
    priority: 50,
    state: 'any',
    event: 'worker asks anything else',
    actor: 'raise-stop',
    act: 'stop',
    stop: 9,
    status: 'needs_you',
    guard: (s) => Boolean(s.worker?.ask) && !isBenignAsk(s.worker?.ask),
    note: (s) => `the worker is blocked: ${s.worker?.ask?.question ?? '(no question recorded)'}`
  },
  {
    id: 'any-owner-answer',
    scope: 'any',
    priority: 30,
    state: 'any',
    event: 'owner answer names an option',
    actor: 'loop-step',
    act: 'option',
    status: (s) => optionFor(s)?.action?.status ?? 'working',
    reason: (s) => optionFor(s)?.action?.reason ?? null,
    // §4: "that option's action, then re-evaluate" — so the decision names the re-evaluation.
    recheck: ['re-evaluate the item after the option action'],
    guard: (s) => optionFor(s) !== null,
    note: (s) =>
      `stop ${String(s.answer?.cause)} answered with "${s.answer?.option}"; run its action, then re-evaluate`
  },
  {
    id: 'any-hold',
    scope: 'any',
    priority: 10,
    state: 'any',
    event: 'global hold',
    actor: 'every script',
    act: 'none',
    status: null,
    guard: (s) => s.hold === true,
    note: () => 'the global hold is set; nothing transitions, the base-health flag included (§4)'
  },
  {
    id: 'any-issue-closed',
    scope: 'any',
    priority: 20,
    state: 'any',
    event: 'issue closed or unlabelled',
    actor: 'loop-step',
    act: 'close',
    status: 'canceled',
    // §4: the worker is stopped too. Nothing here executes that — the mail asks for it, because a botless
    // script has no session to stop (§3 fact 1 covers the write, and the worker is the bot's to stop).
    also: () => ['stop the worker'],
    reason: (s) =>
      s.issue === 'closed'
        ? 'the issue was closed mid-flight'
        : 'the issue lost its label mid-flight',
    // A merged item whose issue closed is `merged`, not canceled: "closes #n" makes the closure expected.
    guard: (s) => s.merged !== true && (s.issue === 'closed' || s.issue === 'unlabelled'),
    note: () => 'closed, the worker stopped, nothing merged'
  }
]

function shortHead(head) {
  return head?.sha ? String(head.sha).slice(0, 10) : '(no head)'
}

/**
 * A question the session may answer on its own: reversible, inside the item's scope, and carrying the
 * session's own recommendation. Anything else is §7 stop 9 — the split §4 draws on one row.
 */
export function isBenignAsk(ask) {
  return Boolean(ask) && ask.reversible === true && ask.inScope === true && ask.recommended === true
}

/** The option an owner's answer names, or null when the answer names none this cause carries. */
export function optionFor(state) {
  const answer = state?.answer
  if (!answer || !answer.option) {
    return null
  }
  const action = actionFor(answer.cause, answer.option)
  return action ? { key: answer.option, action } : null
}

function cell(value, state) {
  return typeof value === 'function' ? value(state) : value
}

function decide(row, state) {
  return {
    row: row.id,
    act: cell(row.act, state),
    actor: row.actor,
    status: cell(row.status, state),
    // A cross-cutting row changes no stage, so it reports where the item already is.
    stage: row.stage === undefined ? (state?.stage ?? null) : cell(row.stage, state),
    stop: row.stop ?? null,
    option: row.id === 'any-owner-answer' ? (optionFor(state)?.action ?? null) : null,
    wait: cell(row.wait, state) ?? null,
    reason: cell(row.reason, state) ?? null,
    also: cell(row.also, state) ?? [],
    recheck: row.recheck ?? null,
    hold: row.hold === true,
    assumptions: row.assumptions === true,
    note: row.note(state)
  }
}

function ordered(scope) {
  return STATE_TABLE.filter((row) => row.scope === scope).sort(
    (a, b) => (a.priority ?? 0) - (b.priority ?? 0)
  )
}

const ANY_ROWS = ordered('any')
const STATE_ROWS = ordered('state')

/**
 * Where a spent §10 budget is evaluated: after the rows that must still win (the hold, a closed issue, an
 * owner's answer — "raise the cap" is the answer to a spent budget) and before every row that would spend
 * more (an irreversible ask means spend already stopped, but the question is the thing to raise; a stall
 * re-dispatch and a fix are both new turns).
 */
const ALL_ROWS = [...ANY_ROWS, ...STATE_ROWS]
/** A row that spends: it starts a worker, opens or merges a PR, or rebases one (§10's budgets are about spend). */
const FREE_ROWS = ALL_ROWS.filter((row) => row.spends !== true)
const SPENDING_ROWS = ALL_ROWS.filter((row) => row.spends === true)

function stopDecision(cause, state) {
  return {
    row: `stop-${String(cause)}`,
    act: 'stop',
    actor: 'raise-stop',
    status: 'needs_you',
    stage: state?.stage ?? null,
    stop: cause,
    option: null,
    wait: null,
    reason: null,
    also: [],
    recheck: null,
    hold: false,
    assumptions: false,
    note: `stop ${String(cause)}: ${stopCause(cause).cause}`
  }
}

function nothing(state) {
  return {
    row: null,
    act: 'none',
    actor: 'loop-step',
    status: null,
    stage: state?.stage ?? null,
    stop: null,
    option: null,
    wait: null,
    reason: null,
    also: [],
    recheck: null,
    hold: false,
    assumptions: false,
    note: 'no row matches this state'
  }
}

/**
 * The next action for one item. A state no row matches is not an error: a §7 predicate may still hold,
 * and otherwise the answer is "nothing to do", because a ticker that throws on an unremarkable item stops
 * watching every other one.
 */
export function nextAction(state) {
  // A row that spends nothing always gets its answer first: ending an item, reporting a merge, raising a
  // stop. Only spend is budgeted, so only spend waits for the cap check.
  for (const row of FREE_ROWS) {
    if (row.guard(state)) {
      return decide(row, state)
    }
  }
  // §7: while a stop is unanswered, nothing merges, the branch is not reset, and *spend stops*.
  if (state?.status === 'needs_you') {
    return { ...nothing(state), note: 'a stop is unanswered, so spend stops until it is (§7)' }
  }
  // §10's budget before any row that would spend more: a spent cap is stop 4, not one more attempt.
  if (causeFires(4, state)) {
    return stopDecision(4, state)
  }
  for (const row of SPENDING_ROWS) {
    if (row.guard(state)) {
      return decide(row, state)
    }
  }
  const cause = stopCauseFor(state)
  return cause === null ? nothing(state) : stopDecision(cause, state)
}

/** §4's own claim, checkable: the number of rows a test must cover. */
export const STATE_TABLE_ROWS = STATE_TABLE.length

/**
 * One row's decision, by id. Why it is exported: a resumed intent replays the row that took the decision, and
 * re-matching the table cannot — a re-dispatch's own confirmed stop settles the old link, so `workerFacts`
 * reports the worker dead and `any-worker-stalled` is not allowed to fire on a dead one.
 */
export function decisionForRow(id, state) {
  const row = STATE_TABLE.find((entry) => entry.id === id)
  return row ? decide(row, state) : null
}

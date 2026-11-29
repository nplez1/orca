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

import {
  MAX_GATE_ATTEMPTS,
  MAX_REVIEW_ROUNDS,
  openFindings,
  stopCause,
  stopCauseFor,
  verdictCovers
} from './stop-causes.mjs'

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
    guard: (s) =>
      s.stage === 'review' &&
      verdictCovers(s.verdict, s.head?.sha) &&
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
      verdictCovers(s.verdict, s.head?.sha) &&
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
    stage: 'review',
    guard: (s) => s.stage === 'review' && stopCauseFor(s) === 1,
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
    guard: (s) => s.stage === 'gates' && s.gates?.verdict === 'pass',
    // §4: pr-open, or `merging` directly when the disposition is `auto` — same PR, handed on.
    also: (s) => (s.disposition === 'auto' ? ['merge-if-ready'] : []),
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
    guard: (s) =>
      s.stage === 'gates' &&
      s.gates?.verdict === 'fail' &&
      s.gates?.fixable === true &&
      s.gates?.baseRepro !== 'reproduces' &&
      (s.caps?.gateAttempts ?? 0) < MAX_GATE_ATTEMPTS,
    note: (s) =>
      `gate attempt ${String((s.caps?.gateAttempts ?? 0) + 1)} of ${String(MAX_GATE_ATTEMPTS)}: ${(s.gates?.failing ?? []).join(', ') || 'see the gate'}`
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
    status: (s) => (s.disposition === 'auto' ? 'working' : 'done'),
    stage: (s) => (s.disposition === 'auto' ? 'merging' : 'pr-open'),
    guard: (s) =>
      s.stage === 'pr-open' &&
      s.ci === 'green' &&
      verdictCovers(s.verdict, s.head?.sha) &&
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
    guard: (s) => s.stage === 'pr-open' && s.ci === 'red',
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
    id: 'pr-open-conflict-second',
    scope: 'state',
    state: 'pr-open',
    event: 'textual conflict, second time',
    actor: 'raise-stop',
    act: 'stop',
    stop: 5,
    status: 'needs_you',
    stage: 'pr-open',
    guard: (s) => s.stage === 'pr-open' && stopCauseFor(s) === 5,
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
    guard: (s) => s.stage === 'merging' && s.merged === true,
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
    guard: (s) => s.stage === 'merged' && s.baseRed === true,
    note: () =>
      'the base went red after this merged: repair item on the monitor and the merge hold set'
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
      !s.worker?.ask &&
      (s.worker?.silentMinutes ?? 0) > WORKER_SILENCE_MINUTES &&
      s.worker?.livenessChecked === true &&
      s.worker?.stopped === true &&
      (s.worker?.redispatches ?? 0) < 1,
    note: (s) =>
      `worker silent ${String(s.worker?.silentMinutes)} min, liveness checked and the stop confirmed; re-dispatch once`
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
    status: (s) => statusForOption(optionFor(s)),
    recheck: true,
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
    note: () => 'the global hold is set; nothing transitions'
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
    also: () => ['stop-worker'],
    reason: (s) =>
      s.issue === 'closed'
        ? 'the issue was closed mid-flight'
        : 'the issue lost its label mid-flight',
    guard: (s) => s.issue === 'closed' || s.issue === 'unlabelled',
    note: () => 'closed, the worker stopped, nothing merged'
  }
]

/** §10's worker-silence knob. */
export const WORKER_SILENCE_MINUTES = 20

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
  const row = STOP_CAUSES_BY_ID.get(answer.cause)
  if (!row) {
    return null
  }
  return row.options.find((option) => option.key === answer.option) ?? null
}

const STOP_CAUSES_BY_ID = new Map([1, 2, 3, 4, 5, 6, 7, 8, 9].map((id) => [id, stopCause(id)]))

/** Answering a stop moves an item back to In progress, unless the answer is to drop it. */
function statusForOption(option) {
  if (!option) {
    return null
  }
  if (option.action.act === 'abandon') {
    return 'canceled'
  }
  return option.action.act === 'park' || option.action.act === 'wait' ? 'waiting' : 'working'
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
 * The next action for one item. Cross-cutting rows first — the hold above all, because §4 says nothing
 * transitions while it is set — then the stage rows in §4's order. A state no row matches is not an
 * error: a §7 predicate may still hold, and otherwise the answer is "nothing to do", because a ticker
 * that throws on an unremarkable item stops watching every other one.
 */
export function nextAction(state) {
  for (const row of ANY_ROWS) {
    if (row.guard(state)) {
      return decide(row, state)
    }
  }
  for (const row of STATE_ROWS) {
    if (row.guard(state)) {
      return decide(row, state)
    }
  }
  const cause = stopCauseFor(state)
  if (cause !== null) {
    return {
      row: `stop-${String(cause)}`,
      act: 'stop',
      actor: 'raise-stop',
      status: 'needs_you',
      stage: state?.stage ?? null,
      stop: cause,
      wait: null,
      reason: null,
      also: [],
      recheck: null,
      hold: false,
      assumptions: false,
      note: `stop ${String(cause)}: ${stopCause(cause).cause}`
    }
  }
  return {
    row: null,
    act: 'none',
    actor: 'loop-step',
    status: null,
    stage: state?.stage ?? null,
    stop: null,
    wait: null,
    reason: null,
    also: [],
    recheck: null,
    hold: false,
    assumptions: false,
    note: 'no row matches this state'
  }
}

/** §4's own claim, checkable: the number of rows a test must cover. */
export const STATE_TABLE_ROWS = STATE_TABLE.length

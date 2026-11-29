// The nine stops of bot-system-spec.md §7, as data: cause, the evidence each requires, its fixed
// option set, and the code each option runs.
//
// The point of the table is that a stop is not a judgement. Only causes 2 and 9 need a model *to raise*
// (§7, last line): an agent reporting it cannot implement something, and a worker asking a question that
// is not reversible-and-recommended, both arrive as a report — nothing in recorded state implies them.
// Every other cause is a predicate over state the board and the markers already hold, which is what
// `detect` is.
//
// Options are data too, and each one's action is named here rather than in prose, so an owner's answer
// can be routed by `actionFor` instead of being interpreted by whoever reads the mail.

import { BLOCKING } from '../review-packets/verdict.mjs'
import { botItemSetLine, decisionItemLine, withRecord } from './bot-status-mail.mjs'

/** bot-system-spec.md §10. */
export const MAX_GATE_ATTEMPTS = 2
export const MAX_REVIEW_ROUNDS = 2
export const MAX_WORKER_TURNS = 8
export const MAX_WORKER_STARTS_PER_DAY = 10

/** §7: a stop is a `needs-you` item on Hermes's shelf, carrying the work item's id. */
export const SHELF_BOT = 'Hermes'

/**
 * Why resolved-not-equal-true rather than `resolved === false`: an artifact written before the flag was
 * recorded has not addressed the finding, and §6 makes an unaddressed finding open, not clean.
 */
export function openFindings(verdict) {
  const findings = Array.isArray(verdict?.findings) ? verdict.findings : []
  return findings.filter((finding) => BLOCKING.has(finding?.severity) && finding?.resolved !== true)
}

/** Whether the artifact was written against this head, or against one the loop recorded as covered. */
export function verdictCovers(verdict, head) {
  if (!verdict || !head) {
    return false
  }
  if (verdict.head === head) {
    return true
  }
  return Array.isArray(verdict.coveredHeads) && verdict.coveredHeads.includes(head)
}

/**
 * §6's covered delta: commits since the verdict are covered only when they touch nothing but the files of
 * its MINOR/NIT findings. Anything else voids it, and so does an unreadable change list — `null` is not
 * "no files changed".
 */
export function coveredDelta(verdict, changedFiles) {
  if (!verdict || !Array.isArray(changedFiles)) {
    return false
  }
  if (changedFiles.length === 0) {
    return true
  }
  const allowed = new Set(
    (Array.isArray(verdict.findings) ? verdict.findings : [])
      .filter((finding) => finding?.severity === 'MINOR' || finding?.severity === 'NIT')
      .map((finding) => finding.file)
      .filter(Boolean)
  )
  return changedFiles.every((file) => allowed.has(file))
}

/** Whether a §10 budget is spent for this item, which is stop 4's whole evidence. */
export function budgetExhausted(state) {
  const caps = state?.caps ?? {}
  if ((caps.gateAttempts ?? 0) >= MAX_GATE_ATTEMPTS && state?.gates?.verdict === 'fail') {
    return 'gate attempts'
  }
  if ((caps.workerTurns ?? 0) >= MAX_WORKER_TURNS) {
    return 'worker turns'
  }
  if ((caps.workerStarts ?? 0) >= MAX_WORKER_STARTS_PER_DAY) {
    return 'worker starts today'
  }
  return null
}

/**
 * The table, in §7's order. `detect` is null exactly for the two causes a model raises, and `needsModel`
 * says so: a script that inferred either from a red gate would raise stop 2 on an ordinary failure.
 */
export const STOP_CAUSES = [
  {
    id: 1,
    cause: 'non-minor findings open after 2 rounds',
    evidence: 'the findings, and the head each round covered',
    ask: 'Two review rounds left non-minor findings open. How should this land?',
    options: [
      {
        key: 'one-more-round',
        label: 'One more round',
        detail: 'a third review, which §6 says needs the owner',
        action: { act: 'review' }
      },
      {
        key: 'reshape',
        label: 'Reshape',
        detail: 're-scope the branch and review from R1 again',
        action: { act: 'dispatch', spec: 'reshape' }
      },
      {
        key: 'merge-with-finding',
        label: 'Merge with the finding',
        detail: 'merge, listing the open finding in the PR body',
        action: { act: 'merge', recordFinding: true }
      },
      {
        key: 'abandon',
        label: 'Abandon',
        detail: 'close the item; the branch is kept',
        action: {
          act: 'abandon',
          status: 'canceled',
          reason: 'stop 1 answered: abandon the branch'
        }
      }
    ],
    needsModel: false,
    detect: (state) =>
      (state?.verdict?.rounds ?? 0) >= MAX_REVIEW_ROUNDS &&
      state?.verdict?.coversHead === true &&
      openFindings(state.verdict).length > 0
  },
  {
    id: 2,
    cause: 'agent reports it cannot be implemented',
    evidence: 'what was attempted, and the specific blocker',
    ask: 'The agent reports this cannot be implemented. Which way now?',
    options: [
      {
        key: 'narrow-scope',
        label: 'Narrow the scope',
        detail: 'implement the part that works, and file the rest',
        action: { act: 'dispatch', spec: 'narrow-scope' }
      },
      {
        key: 'different-approach',
        label: 'Different approach',
        detail: 're-attempt with the blocker named in the task',
        action: { act: 'dispatch', spec: 'different-approach' }
      },
      {
        key: 'park',
        label: 'Park it',
        detail: 'leave it waiting, nothing running',
        action: { act: 'park', status: 'waiting' }
      },
      {
        key: 'abandon',
        label: 'Abandon',
        detail: 'close the item; the branch is kept',
        action: {
          act: 'abandon',
          status: 'canceled',
          reason: 'stop 2 answered: abandon the branch'
        }
      }
    ],
    needsModel: true,
    detect: null
  },
  {
    id: 3,
    cause: 'unfixable gate failure',
    evidence: '`base-repro` says reproduces; nothing else qualifies',
    ask: 'The gate failure reproduces on the base. How do you want it handled?',
    options: [
      {
        key: 'waive-and-merge',
        label: 'Waive and merge',
        detail: 'the waiver goes in the PR body',
        action: { act: 'merge', waiver: true }
      },
      {
        key: 'wait',
        label: 'Wait',
        detail: 'wait on the base repair',
        action: { act: 'wait', status: 'waiting' }
      },
      {
        key: 'abandon',
        label: 'Abandon',
        detail: 'close the item; the branch is kept',
        action: {
          act: 'abandon',
          status: 'canceled',
          reason: 'stop 3 answered: abandon the branch'
        }
      }
    ],
    needsModel: false,
    detect: (state) => state?.gates?.baseRepro === 'reproduces'
  },
  {
    id: 4,
    cause: 'budget exhausted',
    evidence: 'a cap from §10 was hit',
    ask: 'A §10 budget for this item is spent. What should happen to it?',
    options: [
      {
        key: 'raise',
        label: 'Raise the cap',
        detail: 'one more attempt at the spent budget',
        action: { act: 'raise' }
      },
      {
        key: 'park',
        label: 'Park it',
        detail: 'leave it waiting, nothing running',
        action: { act: 'park', status: 'waiting' }
      },
      {
        key: 'abandon',
        label: 'Abandon',
        detail: 'close the item; the branch is kept',
        action: {
          act: 'abandon',
          status: 'canceled',
          reason: 'stop 4 answered: abandon the branch'
        }
      }
    ],
    needsModel: false,
    detect: (state) => budgetExhausted(state) !== null
  },
  {
    id: 5,
    cause: 'textual conflict, second time',
    evidence: '`gh pr view` says CONFLICTING twice',
    ask: 'The branch conflicts with its base a second time. Rebase again?',
    options: [
      {
        key: 'rebase-again',
        label: 'Rebase again',
        detail: 'one more script rebase, then gates',
        action: { act: 'rebase' }
      },
      {
        key: 'abandon',
        label: 'Abandon',
        detail: 'close the item; the branch is kept',
        action: {
          act: 'abandon',
          status: 'canceled',
          reason: 'stop 5 answered: abandon the branch'
        }
      }
    ],
    needsModel: false,
    detect: (state) => (state?.base?.conflictCount ?? 0) >= 2
  },
  {
    id: 6,
    cause: 'worker died',
    evidence: 'no progress past the deadline, liveness confirmed',
    ask: 'The worker is dead. Retry it once more?',
    options: [
      {
        key: 'retry',
        label: 'Retry',
        detail: 'a fresh worker on the same branch',
        action: { act: 'dispatch', spec: 'retry' }
      },
      {
        key: 'abandon',
        label: 'Abandon',
        detail: 'close the item; the branch is kept',
        action: {
          act: 'abandon',
          status: 'canceled',
          reason: 'stop 6 answered: abandon the branch'
        }
      }
    ],
    needsModel: false,
    // `dead` is derived by the reader from the link state and the host's own `exited` verdict; the
    // liveness vocabulary is `live | exited | unverifiable`, so there is no `dead` verdict to read.
    detect: (state) => state?.worker?.dead === true
  },
  {
    id: 7,
    cause: 'reviewer unreachable',
    evidence: 'dispatch refused or failed twice',
    ask: 'The reviewer could not be reached twice. What next?',
    options: [
      {
        key: 'retry-later',
        label: 'Retry later',
        detail: 'wait, then dispatch the same reviewer',
        action: { act: 'wait', status: 'waiting' }
      },
      {
        key: 'another-model',
        label: 'Another enabled model',
        detail: 'a model enabled on this machine, not a substitute id',
        action: { act: 'dispatch', spec: 'reviewer-fallback' }
      },
      {
        key: 'abandon',
        label: 'Abandon',
        detail: 'close the item; the branch is kept',
        action: {
          act: 'abandon',
          status: 'canceled',
          reason: 'stop 7 answered: abandon the branch'
        }
      }
    ],
    needsModel: false,
    detect: (state) => (state?.reviewer?.failures ?? 0) >= 2
  },
  {
    id: 8,
    cause: 'issue closed or unlabelled',
    evidence: 'the label is gone, or the issue closed mid-flight',
    ask: 'The issue left the pipeline mid-flight. Reopen it?',
    options: [
      {
        key: 'reopen',
        label: 'Reopen',
        detail: 'back to the pipeline with its label',
        action: { act: 'reopen' }
      },
      {
        key: 'discard',
        label: 'Discard',
        detail: 'close the item; nothing is merged',
        action: { act: 'abandon', status: 'canceled', reason: 'stop 8 answered: discard the work' }
      }
    ],
    needsModel: false,
    detect: (state) => state?.issue === 'closed' || state?.issue === 'unlabelled'
  },
  {
    id: 9,
    cause: 'worker asks a non-reversible question',
    evidence: "the session's `needs-you` report",
    ask: 'The worker is blocked on a question only you can answer. Answer it?',
    options: [
      {
        key: 'answer',
        label: 'Answer',
        detail: 'relay the answer into the session',
        action: { act: 'answer-worker' }
      },
      {
        key: 'abandon',
        label: 'Abandon',
        detail: 'close the item; the branch is kept',
        action: {
          act: 'abandon',
          status: 'canceled',
          reason: 'stop 9 answered: abandon the branch'
        }
      }
    ],
    needsModel: true,
    detect: null
  }
]

const BY_ID = new Map(STOP_CAUSES.map((row) => [row.id, row]))

/**
 * The causes a model has to raise. Nothing else in this file consults it; it exists so a caller cannot
 * quietly treat a missing `detect` as "this cause never happens".
 */
export const MODELLED_CAUSES = new Set(
  STOP_CAUSES.filter((row) => row.needsModel).map((row) => row.id)
)

export function stopCause(id) {
  const row = BY_ID.get(Number(id))
  if (!row) {
    throw new Error(`no stop cause ${String(id)}; §7 names 1..9`)
  }
  return row
}

/** One cause's own predicate, for a row that must not be masked by an earlier cause's. */
export function causeFires(id, state) {
  const row = stopCause(id)
  return row.detect !== null && row.detect(state) === true
}

/** The first predicate that holds, in §7's order; the modelled causes never fire from state. */
export function stopCauseFor(state) {
  const row = STOP_CAUSES.find((entry) => entry.detect !== null && entry.detect(state) === true)
  return row ? row.id : null
}

/** An option's action, by the key an owner's answer names. */
export function actionFor(id, key) {
  const option = stopCause(id).options.find((entry) => entry.key === key)
  return option ? option.action : null
}

/** Options as the mail lists them: the order is the preference order, labelled for a quick reply. */
export function stopOptions(id) {
  return stopCause(id).options.map((option) => ({ label: option.label, detail: option.detail }))
}

/**
 * The stop as mail. Two writes, because §7 wants both: the work item goes `needs-you` on its own board
 * (its bot's write), and the decision is a `needs-you` item on Hermes's shelf carrying the work item's id
 * (which that bot creates with `--for`, since a script cannot create one at all).
 */
export function stopMail({
  id,
  number,
  expectedVersion = null,
  context,
  evidence = [],
  recommended = null,
  orca
}) {
  const row = stopCause(id)
  const details = Array.isArray(evidence) ? evidence.filter(Boolean) : [evidence].filter(Boolean)
  const record = botItemSetLine({
    orca,
    number,
    expectedVersion,
    status: 'needs_you',
    comment: context,
    ask: row.ask,
    options: row.options,
    recommended
  })
  const shelfRecord = decisionItemLine({
    orca,
    workNumber: number,
    ask: row.ask,
    options: row.options,
    recommended,
    host: SHELF_BOT
  })
  const lines = [
    `Stop ${row.id}: ${row.cause}.`,
    '',
    `Evidence required: ${row.evidence}.`,
    ...(details.length > 0 ? ['', ...details.map((line) => `- ${line}`)] : []),
    '',
    'Nothing merges, the branch is not reset or deleted, and spend stops until this is answered.',
    `The decision belongs on ${SHELF_BOT}'s shelf, and the answer is routed by work item #${String(number)}.`
  ]
  return {
    record,
    shelfRecord,
    subject: `Stop ${row.id}: ${row.cause}`,
    body: withRecord(lines.join('\n'), [record, shelfRecord])
  }
}

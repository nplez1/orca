// What the loop says and sends: the task or review statement, the dispatch argv, and the mail that
// carries the write (§2, §6, §9). Split from `local/loop-step.mjs` for one reason — a stanza of prompt
// text and argv per act is not the tick's job, and the tick is the part with a deadline to meet.

import { spawn } from 'node:child_process'
import {
  DEFAULT_ORCA,
  argvLine,
  botItemCommentLine,
  botItemSetLine,
  withRecord
} from './bot-status-mail.mjs'
import { VERDICT_FENCE } from '../review-packets/verdict.mjs'
import { REVIEWER } from '../pr-body-claims.mjs'
import { stopMail } from './stop-causes.mjs'

/** A note trimmed to a limit with an ellipsis, never silently cut mid-word. */
export function fit(text, max) {
  const value = String(text ?? '')
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`
}

/** The worker's task statement. §2: a coding session edits and checks its branch, and does no more. */
export function taskSpec({ item, decision, disposition }) {
  const rules = [
    '- Own this branch until it is merge-ready. Do not merge, do not open the PR, do not write items.',
    '- Do not ask the owner. A question that is reversible, in scope and one you can recommend: answer it',
    '  and record the answer under Assumptions in the PR body. Anything else, report it back.',
    '- Verify with `pnpm check:changed` before you report; do not run the release gate.'
  ]
  return [
    `# Item #${item.number}: ${item.title}`,
    item.description ? `\n${item.description}` : '',
    `\nStage: ${decision.stage ?? 'fix'} — ${decision.note}.`,
    `Disposition: ${disposition ?? '(unrecorded — the merge is refused, §5)'}.`,
    '',
    'Rules:',
    ...rules,
    ''
  ]
    .filter((line) => line !== '')
    .join('\n')
}

/**
 * A review is a different job from a fix (§6): read-only, one round, the reviewer named in
 * `pr-body-claims.mjs`, and the packet inline because a reviewer that has to explore costs three times as
 * much and reads the wrong thing. The diff itself is the bot's to paste — this only states the contract.
 */
export function reviewSpec({ item, head, base = 'main', diff = null, changedFiles = [] }) {
  return [
    `# Review round for item #${item.number}: ${item.title}`,
    '',
    item.description ? `${item.description}\n` : '',
    `Review the branch's diff against ${base} at head ${head?.sha ?? '(unknown head)'}.`,
    '',
    'Rules (§6, and AGENTS.md § PR gate 2):',
    '- Read-only. Do not edit code, run gates, push, or open or merge a PR.',
    '- Label every finding BLOCKER, SHOULD-FIX, MINOR or NIT, with its file and line.',
    `- End with one verdict block, fenced as \`\`\`${VERDICT_FENCE}, holding JSON with the head SHA and a`,
    '  findings list whose entries carry severity, file, title and a resolved flag.',
    `- The reviewer is ${REVIEWER.name} at thinking ${REVIEWER.thinking}; a different model is a decision,`,
    '  not a substitution.',
    '',
    ...(changedFiles.length > 0
      ? [
          `Changed files (${String(changedFiles.length)}):`,
          ...changedFiles.map((file) => `- ${file}`),
          ''
        ]
      : []),
    diff
      ? ['```diff', diff.trimEnd(), '```', '']
      : ['(The loop could not read the diff; read it from the branch.)', '']
  ]
    .filter((line) => line !== '')
    .join('\n')
}

/**
 * Why no `--item`: the host's `worker-start --item` runs `itemsWriter`, which refuses anything but a bot's
 * own chat (§3 fact 1). The dispatch goes out without it, and the link is mailed as a line the bot runs.
 */
/** Antigravity's model id for each reviewer alias (the `agy` CLI resolves the family, not the short alias). */
const AGY_REVIEWER_MODEL = {
  neon: 'gemini-4-neon',
  carbon: 'gemini-4-carbon',
  hydrogen: 'gemini-4-hydrogen',
  opus: 'claude-opus-5-5',
  sonnet: 'claude-sonnet-5-5'
}

/** The worker agent and model spelling a review dispatch names, per the reviewer's provider. */
export function reviewerWorkerTarget() {
  return REVIEWER.provider === 'agy'
    ? { agent: 'antigravity', model: AGY_REVIEWER_MODEL[REVIEWER.alias] ?? REVIEWER.alias }
    : { agent: null, model: REVIEWER.alias }
}

export function dispatchArgv({ decision, item, options }) {
  const argv = [
    options.orca,
    'orchestration',
    'worker-start',
    '--spec-file',
    '-',
    '--agent',
    options.agent,
    '--worktree',
    options.worktree,
    '--name',
    `item-${item.number}-${decision.act}`,
    '--json'
  ]
  if (decision.act === 'review') {
    // The reviewer's provider decides the agent and model spelling: a Claude worker takes the CLI alias
    // (`--model opus`), an Antigravity worker takes its agent id and an agy model family id.
    const target = reviewerWorkerTarget()
    if (target.agent) {
      argv[argv.indexOf('--agent') + 1] = target.agent
    }
    argv.push('--model', target.model, '--effort', REVIEWER.thinking)
  }
  return argv
}

/** The linkage the loop cannot make: `dispatch:<ctx_id>` on the item. */
export function linkLine({ dispatchId, number, orca = DEFAULT_ORCA }) {
  if (!dispatchId) {
    return null
  }
  // The receipt already names a `dispatch:` id; a second prefix would link nothing.
  const ref = String(dispatchId).startsWith('dispatch:')
    ? String(dispatchId)
    : `dispatch:${dispatchId}`
  return argvLine([orca, 'bot', 'item', 'link', String(number), ref])
}

/**
 * The one line the bot records, built and validated where every other write is — a botless script cannot
 * write an item (§3 fact 1), and a line that would be refused on arrival costs the bot a whole turn.
 */
export function recordFor(decision, { number, expectedVersion = null, orca = DEFAULT_ORCA }) {
  if (decision.stop !== null) {
    return null
  }
  if (decision.status === null) {
    return botItemCommentLine({ orca, number, text: `${decision.act}: ${decision.note}` })
  }
  return botItemSetLine({
    orca,
    number,
    expectedVersion,
    status: decision.status,
    note: decision.wait ?? fit(decision.note, 200),
    reason: decision.reason
  })
}

/**
 * The mail for one decision: a stop is `raise-stop`'s mail, whose option set is data (§7), and everything
 * else is a status line plus the verbatim write. Both are `--type status`: fact 4 makes a script's mail
 * information, and no bot can answer a script anyway.
 */
export function mailFor({ decision, item, expectedVersion = null, evidence = [], link = null }) {
  if (decision.stop !== null) {
    const stop = stopMail({
      id: decision.stop,
      number: item.number,
      expectedVersion,
      context: fit(`${decision.row}: ${decision.note}`, 200),
      evidence
    })
    return { subject: stop.subject, body: stop.body, record: stop.record, shelf: stop.shelfRecord }
  }
  const record = recordFor(decision, { number: item.number, expectedVersion })
  const lines = [
    `#${item.number} §4 "${decision.row ?? 'no row'}": ${decision.note}.`,
    '',
    `Stage ${decision.stage ?? '-'} · act ${decision.act} · actor ${decision.actor}`,
    ...(decision.also.length > 0 ? [`Also, for you to run: ${decision.also.join(', ')}`] : []),
    ...(decision.recheck ? [`Re-check after acting: ${decision.recheck.join(', ')}`] : []),
    ...(decision.hold
      ? ['The one hold flag belongs with this: nothing transitions until it clears.']
      : []),
    ...evidence.map((line) => `- ${line}`)
  ]
  return {
    subject: `#${item.number} ${decision.act}: ${decision.row ?? 'no row'}`,
    body: withRecord(lines.join('\n'), [record, ...(link ? [link] : [])].filter(Boolean)),
    record,
    shelf: null
  }
}

/**
 * A command fed on stdin. Why not `execFile` with `input`: that option belongs to the sync/spawn API, so an
 * async call would leave the child's stdin open and a CLI that reads it would hang the tick.
 */
export function runWithInput(argv, input) {
  return new Promise((settle, fail) => {
    const child = spawn(argv[0], argv.slice(1), { stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    child.on('error', fail)
    child.on('close', (code) => {
      // stdout is where a refusal's JSON lands, so it is handed back rather than discarded.
      if (code === 0) {
        settle({ stdout, stderr })
      } else {
        fail(new Error(stderr.trim() || stdout.trim() || `exit ${String(code)}`))
      }
    })
    // A child that exits before reading all of it raises EPIPE; that is the child's answer, not a crash.
    child.stdin.on('error', () => {})
    child.stdin.end(input)
  })
}

/** What the mail cites, so the bot records a transition with its evidence rather than a bare line. */
export function evidenceFor(item, state) {
  return [
    `status ${item.status}, stage ${state.stage}, disposition ${state.disposition ?? '(unrecorded)'}`,
    state.head?.sha ? `head ${state.head.sha}` : null,
    state.gates?.problem ? `gates: ${state.gates.problem}` : null,
    state.verdict
      ? `verdict R${String(state.verdict.rounds)} on ${String(state.verdict.head).slice(0, 10)}`
      : null,
    ...(state.openFindings > 0 ? [`${String(state.openFindings)} non-minor finding(s) open`] : []),
    ...(state.guarded ?? []).slice(0, 5).map((file) => `guarded path touched: ${file}`)
  ].filter(Boolean)
}

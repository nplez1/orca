#!/usr/bin/env node
// The pre-PR loop, as a total function of recorded state (bot-system-spec.md §4, §9 `loop-step`).
//
// Why a script: §4 says `loop-step` implements exactly its table, and the only way to hold a script to a
// table is to make the table the data it walks. `local/lib/loop-state-table.mjs` is that table, and
// `local/lib/loop-records.mjs` is what it reads. This file is the part that acts.
//
// What it may do (§2, §9): read the board, read the dispatch runs the items link, dispatch with
// `worker-start`, and mail the owning bot `--type status`. What it may not: write an item (§3 fact 1) or
// link a dispatch to one — `worker-start --item` runs `itemsWriter` on the host and is refused without a
// bot session, so the loop dispatches without `--item` and mails the bot the `bot item link` line that
// would do it. So every transition it wants leaves as one line in a status mail, and the bot records it.
//
//   node local/loop-step.mjs                     # read the board and print the next action per item
//   node local/loop-step.mjs --act                # do it: dispatch workers, mail the owning bots
//   node local/loop-step.mjs --item 12 --json     # one item, as JSON
//   node local/loop-step.mjs --record-verdict answer.md --head <sha> --item 12   # §6: store it by SHA
//
// Dry by default on purpose: the mail and the dispatch are outward-facing and irreversible, so the
// ticker (§13) is the caller that passes `--act` and a human at a terminal sees the plan first.
//
// One transition per (item, row, head): a `*/2` ticker that re-mailed the same decision would wake the bot
// thirty times an hour, so a row already recorded for that head is spent, and a lock keeps two ticks from
// racing. Every fact is read for *that item's* head, never for the checkout the ticker happens to run in.
//
// Exit: 0 for a report or a completed tick, 2 for a usage problem. A tick that cannot read one item
// reports it and keeps going: a ticker that dies on one item stops watching every other one.

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { DEFAULT_ORCA, statusMail, withRecord } from './lib/bot-status-mail.mjs'
import {
  dispatchArgv,
  evidenceFor,
  linkLine,
  mailFor,
  reviewSpec,
  runWithInput,
  taskSpec
} from './lib/loop-acts.mjs'
import {
  changedFilesAgainst,
  diffForReview,
  gitCommonDir,
  gitHead,
  readBoard,
  readWorkerFor,
  stateForItem
} from './lib/loop-inputs.mjs'
import {
  alreadyActed,
  appendEvent,
  markerPath,
  readEventLog,
  readJson,
  storeHeadReport,
  storeVerdictAnswer
} from './lib/loop-records.mjs'
import { readHold, resolveStateRoot, writeRecord } from './lib/bot-state.mjs'
// The tick's contract with its readers, exported so a caller (and the tests) can reach them from here.
export { changedFilesAgainst, gitCommonDir, gitHead, readBoard, readWorkerFor, stateForItem }
import { WORKER_SILENCE_MINUTES, decisionForRow, nextAction } from './lib/loop-state-table.mjs'
import { budgetExhausted } from './lib/stop-causes.mjs'

/** §10's numbers, and the few this file owns because §10 does not name them. */
export const DEFAULTS = {
  /** §2: the workflow monitor owns work items and is the only dispatcher. */
  bot: 'workflow-monitor',
  agent: 'claude',
  worktree: 'new-child',
  orca: DEFAULT_ORCA,
  /** A lock older than this is a tick that died, not a tick still working. */
  lockMinutes: 10,
  limit: 100,
  maxPages: 5
}

/** The acts that start a worker, as opposed to handing work to another script (§9). */
export const DISPATCHABLE = new Set(['fix', 'dispatch', 'review'])

export function usage() {
  return `usage: node local/loop-step.mjs [--bot <name>] [--item <n>] [--act] [--json] [--run-gates]

  --bot <name>    the board to read (default ${DEFAULTS.bot}: the only dispatcher, §2)
  --item <n>      one item instead of the whole board
  --act           dispatch, mail and log; without it nothing leaves this process
  --mail-only     mail and log, start no worker: the bot that owns the lane decides and dispatches
  --json          print the decisions as one JSON array
  --run-gates     run local/gate-unit.mjs and local/gate-lint.mjs (queued) instead of naming them
  --record-verdict <file> --head <sha> --item <n>
                  parse a reviewer answer and store its verdict artifact by head SHA (§6)
  --record-head --item <n> --head <sha> --cheap-checks pass|fail [--failing <a,b>]
                  the session's own report: the head it left and what its cheap checks said (§4)
  --pr-body-file <path>
                  the body for local/open-pr.mjs, written by the session; without it the PR is handed on

Also: --orca <path>, --agent <agent>, --worktree <selector>, --log <path>, --loop-dir <path>, --help`
}

export function parseArgs(argv) {
  const options = {
    bot: DEFAULTS.bot,
    item: null,
    act: false,
    //: Mail the transition but start nothing: the bot that owns the lane decides and dispatches.
    mailOnly: false,
    json: false,
    runGates: false,
    orca: DEFAULTS.orca,
    agent: DEFAULTS.agent,
    worktree: DEFAULTS.worktree,
    log: null,
    loopDir: null,
    recordVerdict: null,
    recordHead: false,
    cheapChecks: null,
    failing: [],
    prBody: null,
    head: null,
    help: false
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const value = () => {
      index += 1
      if (index >= argv.length) {
        throw new Error(`${arg} needs a value\n${usage()}`)
      }
      return argv[index]
    }
    if (arg === '--bot') {
      options.bot = value()
    } else if (arg === '--item') {
      options.item = Number(value())
    } else if (arg === '--act') {
      options.act = true
    } else if (arg === '--mail-only') {
      // Implies --act: the mail is the whole point, and a flag that mailed nothing would look
      // identical to a healthy silent tick.
      options.act = true
      options.mailOnly = true
    } else if (arg === '--json') {
      options.json = true
    } else if (arg === '--run-gates') {
      options.runGates = true
    } else if (arg === '--orca') {
      options.orca = value()
    } else if (arg === '--agent') {
      options.agent = value()
    } else if (arg === '--worktree') {
      options.worktree = value()
    } else if (arg === '--log') {
      options.log = value()
    } else if (arg === '--loop-dir') {
      options.loopDir = value()
    } else if (arg === '--record-verdict') {
      options.recordVerdict = value()
    } else if (arg === '--record-head') {
      options.recordHead = true
    } else if (arg === '--cheap-checks') {
      options.cheapChecks = value()
    } else if (arg === '--failing') {
      options.failing = value().split(',')
    } else if (arg === '--pr-body-file') {
      options.prBody = value()
    } else if (arg === '--head') {
      options.head = value()
    } else if (arg === '--help' || arg === '-h') {
      options.help = true
    } else {
      throw new Error(`unknown argument: ${arg}\n${usage()}`)
    }
  }
  requireItemNumber(options, '--item')
  if (options.recordHead) {
    if (!options.head || options.item === null || !options.cheapChecks) {
      throw new Error('--record-head needs --item, --head and --cheap-checks pass|fail')
    }
    if (!['pass', 'fail'].includes(options.cheapChecks)) {
      throw new Error(`--cheap-checks takes pass or fail, got ${String(options.cheapChecks)}`)
    }
  }
  if (options.recordVerdict) {
    if (!options.head) {
      throw new Error(
        '--record-verdict needs --head <sha>: §6 stores the verdict by the head it covered'
      )
    }
    if (options.item === null) {
      throw new Error('--record-verdict needs --item <n>: §6 counts the round on the item')
    }
    requireItemNumber(options, '--item')
  }
  return options
}

function requireItemNumber(options, flag) {
  if (options.item !== null && (!Number.isInteger(options.item) || options.item < 1)) {
    throw new Error(`${flag} takes an item number, got ${String(options.item)}`)
  }
}

// -------------------------------------------------------------------- process plumbing

// -------------------------------------------------------------------- the tick

/**
 * One tick's decisions. Why the lock: two ticks a minute apart would both see the same undecided item and
 * both dispatch. Why the head in the key: a new head is a new decision, and the same head is spent.
 */
export async function planeResults(options) {
  const now = Date.now()
  const commonDir = gitCommonDir()
  const loopDir = options.loopDir ?? join(commonDir, 'orca-loop')
  const logPath = options.log ?? markerPath(loopDir, 'events.jsonl')
  const holdRecord = readHold(resolveStateRoot())
  const hold = holdRecord !== null
  const context = {
    commonDir,
    loopDir,
    logPath,
    head: gitHead(),
    events: readEventLog(logPath),
    hold,
    // The flag's own record, so a reader can tell a red base from an owner's stop without a second file.
    holdRecord,
    // One flag brakes both: base-health's red base sets the same file a Hermes hold sets.
    mergeHold: hold,
    now
  }
  const results = []
  const failures = []
  let board = { items: [], truncated: false }
  try {
    board = await readBoard(options)
  } catch (error) {
    // §3 fact 5's rule for a botless command: the error is the finding, not the exit code.
    failures.push(`could not read the board: ${errorMessage(error)}`)
  }
  for (const item of board.items) {
    if (options.item !== null && item.number !== options.item) {
      continue
    }
    if (item.status === 'done' || item.status === 'canceled') {
      continue
    }
    try {
      const { state, disposition, head } = await stateForItem({ item, options, context })
      if (!state) {
        failures.push(`#${String(item.number)}: no head recorded for it, so nothing can be decided`)
        continue
      }
      // The intent a dead tick left is resumed before the table is consulted. Why it cannot come after: a
      // re-dispatch's own confirmed stop settles the old link, so the worker reads dead and the row may not
      // fire again — and its failed-link `ok:false` row already spends the one retry. Replaying the row by id
      // is what sends the link mail that is still owed without starting a second worker.
      const resumed = resumeIntent({ item, state, disposition, head, context })
      if (resumed) {
        results.push(resumed)
        continue
      }
      // Why a refused replay only defers non-terminal rows: the started intent is the record of a worker that
      // exists and a mail still owed, so an act here would drop it — but a stop is how the item ends, and
      // suppressing that would leave it looping with no stop, retry or printed reason.
      if (
        readIntent(context.loopDir, item.number)?.started === true &&
        nextAction(state).act !== 'stop'
      ) {
        continue
      }
      const decision = nextAction(state)
      if (
        decision.act === 'none' ||
        alreadyActed(context.events, {
          item: item.number,
          row: decision.row,
          head,
          baseRefOid: state.base?.baseRefOid ?? null
        })
      ) {
        continue
      }
      const mail =
        decision.act === 'none'
          ? null
          : mailFor({
              decision,
              item,
              expectedVersion: item.version ?? null,
              evidence: evidenceFor(item, state)
            })
      results.push({ item, state, decision, mail, disposition, head })
    } catch (error) {
      failures.push(`#${String(item.number)}: ${errorMessage(error)}`)
    }
  }
  return { results, context, truncated: board.truncated, failures }
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Whether a state forbids replaying an intent, because the table's own precedence still applies to it: the
 * hold says nothing transitions, an item whose issue closed is over, an unanswered stop stops spend, and a
 * spent §10 budget is stop 4 — the replay mails, which is spend, and a mail that keeps failing would
 * otherwise be retried every tick while each attempt spends the daily cap without ever raising the stop.
 */
function resumeForbidden(state) {
  return (
    state.hold === true ||
    state.status === 'needs_you' ||
    (state.merged !== true && (state.issue === 'closed' || state.issue === 'unlabelled')) ||
    budgetExhausted(state) !== null
  )
}

/**
 * The act an intent says already happened, replayed. Only a dispatch is resumed: `started` is written by the
 * dispatch and nowhere else, and the flag is what makes the replay safe (no second `worker-start`).
 */
function resumeIntent({ item, state, disposition, head, context }) {
  const intent = readIntent(context.loopDir, item.number)
  if (intent?.started !== true || !DISPATCHABLE.has(intent.act) || !intent.row) {
    return null
  }
  if (resumeForbidden(state)) {
    return null
  }
  // Why the row is replayed by id rather than re-matched: a re-dispatch's own confirmed stop settles the old
  // link, so `workerFacts` reports the worker dead and `any-worker-stalled` may not fire on a dead one.
  const replayed = decisionForRow(intent.row, state)
  if (!replayed) {
    return null
  }
  const mail = intent.mailed
    ? null
    : mailFor({
        decision: replayed,
        item,
        expectedVersion: item.version ?? null,
        evidence: evidenceFor(item, state)
      })
  return { item, state, decision: replayed, mail, disposition, head: intent.head ?? head }
}

async function actOn({ item, state, decision, mail, head }, { options, context }) {
  const owner = item.owner?.name ?? options.bot
  const row = {
    at: new Date(context.now).toISOString(),
    item: item.number,
    row: decision.row,
    act: decision.act,
    actor: decision.actor,
    status: decision.status,
    stage: decision.stage,
    stop: decision.stop,
    note: decision.note,
    head,
    disposition: state.disposition,
    conflict: state.base?.conflict === true,
    baseRefOid: state.base?.baseRefOid ?? null,
    option: decision.option?.spec ?? null
  }
  // Recorded before it is performed: a tick that dies between the worker-start and its outcome row leaves
  // no row here at all, so the next tick would start a second worker for the same head. The intent says
  // what already happened, and a tick for the same row and head resumes it instead of repeating it.
  const previous = readIntent(context.loopDir, item.number)
  // Why a terminal act leaves a started intent in place: another row's dispatch already happened and still
  // owes its link mail, and replacing the record would lose it. The act runs and records its own row, then
  // clears nothing, so the replay resumes once the state allows it again.
  const keepsPrevious = previous?.row !== row.row && previous?.started === true
  const intent =
    previous?.row === row.row && previous?.head === head
      ? previous
      : {
          item: item.number,
          row: row.row,
          act: row.act,
          head,
          at: row.at,
          started: false,
          dispatchId: null,
          mailed: false
        }
  const progress = keepsPrevious
    ? () => {}
    : (patch) => writeIntent(context.loopDir, Object.assign(intent, patch))
  if (intent !== previous && !keepsPrevious) {
    progress({})
  }
  // One row per act, carrying its outcome: a second failure row was counted twice by the caps.
  try {
    await perform({ item, state, decision, mail, head, owner, options, intent, progress })
    appendEvent(context.logPath, { ...row, ok: true })
    if (!keepsPrevious) {
      clearIntent(context.loopDir, item.number)
    }
  } catch (error) {
    // A failed act is not spent: the outcome row says so, and the next tick resumes the intent.
    appendEvent(context.logPath, { ...row, ok: false, failed: errorMessage(error) })
    throw error
  }
}

/** An act in flight. Why a file of its own: the log is append-only, and a row there counts against a cap. */
function intentPath(loopDir, number) {
  return markerPath(loopDir, 'intent', `${String(number)}.json`)
}

function readIntent(loopDir, number) {
  const parsed = readJson(intentPath(loopDir, number))
  return parsed && typeof parsed === 'object' ? parsed : null
}

function writeIntent(loopDir, intent) {
  // Renamed into place: a torn intent would read as no intent, which is a second worker.
  return writeRecord(intentPath(loopDir, intent.item), intent)
}

function clearIntent(loopDir, number) {
  rmSync(intentPath(loopDir, number), { force: true })
}

async function perform({ item, state, decision, mail, head, owner, options, intent, progress }) {
  // A resumed act has already sent this mail; sending it again is the wake the one-row-per-act rule exists
  // to prevent, and a retry that repeats only what failed still gets its dispatch.
  if (mail && !intent.mailed) {
    const sent = statusMail({
      to: owner,
      item: item.number,
      subject: mail.subject,
      body: mail.body,
      orca: options.orca
    })
    await runWithInput(sent.argv, sent.body)
    progress({ mailed: true })
  }
  if (DISPATCHABLE.has(decision.act) && !options.mailOnly) {
    await dispatch({ item, state, decision, head, owner, options, intent, progress })
  } else if (DISPATCHABLE.has(decision.act)) {
    // Why the line and not the dispatch: the ticker's job here is to tell the bot what the table says, and
    // the bot's is to decide. Running the same script with --act is the whole decision, so the mail names it
    // rather than leaving the bot to reconstruct a command and a spec it never saw.
    const act = statusMail({
      to: owner,
      item: item.number,
      subject: `#${item.number} ${decision.act}: start it when you agree`,
      body: withRecord(
        `§4 says ${decision.row}: this tick mailed you instead of starting a worker, because the lane is the bot's to drive.`,
        [`${options.orca} loop-step --act --item ${String(item.number)}`]
      ),
      orca: options.orca
    })
    await runWithInput(act.argv, act.body)
    progress({ mailed: true })
  }
  if (decision.act === 'open-pr') {
    await openPullRequest({ item, options })
  }
  if (decision.act === 'gates' && options.runGates) {
    for (const script of ['local/gate-unit.mjs', 'local/gate-lint.mjs']) {
      // A red gate is the normal case, so its non-zero exit is a result, not a thrown tick.
      try {
        await runWithInput(['orca-queue', 'node', script], '')
      } catch (error) {
        console.log(`⚠ ${script}: ${errorMessage(error)}`)
      }
    }
  }
}

/**
 * §4's one re-dispatch asks for "a terminal liveness check and a confirmed stop" before it, so a silent
 * worker is stopped first — the stop is what makes the second worker safe, and its failure is the finding.
 * A resumed act skips the start: the worker it started is the one the link line below names.
 */
async function dispatch({ item, state, decision, head, owner, options, intent, progress }) {
  if (!intent.started) {
    const worker = state.worker
    if (decision.act === 'dispatch' && worker?.ref && !worker.stopConfirmed) {
      await runWithInput(
        [options.orca, 'orchestration', 'worker-stop', '--dispatch', worker.ref, '--json'],
        ''
      )
    }
    const spec =
      decision.act === 'review'
        ? reviewSpec({
            item,
            head: state.head,
            diff: diffForReview(head),
            changedFiles: changedFilesAgainst(head) ?? []
          })
        : taskSpec({ item, decision, disposition: state.disposition })
    const sent = await runWithInput(dispatchArgv({ decision, item, options }), spec)
    // Recorded as soon as the worker exists: the link mail below can fail, and a whole retry would start a
    // second worker for the same head.
    progress({ started: true, dispatchId: dispatchIdOf(sent.stdout) })
  }
  const link = linkLine({ dispatchId: intent.dispatchId, number: item.number })
  if (!link) {
    return
  }
  // The link the platform refuses a botless script (§3 fact 1), mailed to the bot that may make it.
  const mail = statusMail({
    to: owner,
    item: item.number,
    subject: `#${item.number} link the dispatch`,
    body: withRecord(`The dispatch for ${decision.row} started as ${intent.dispatchId}.`, [link]),
    orca: options.orca
  })
  await runWithInput(mail.argv, mail.body)
}

/** §9 says `loop-step` opens the PR; the body is the session's, so it is passed in, never composed here. */
async function openPullRequest({ item, options }) {
  if (!options.prBody) {
    console.log(
      `⚠ #${String(item.number)}: gates are green; run local/open-pr.mjs with the session's body`
    )
    return
  }
  await runWithInput(
    [process.execPath, 'local/open-pr.mjs', '--title', item.title, '--body-file', options.prBody],
    ''
  )
}

function dispatchIdOf(stdout) {
  try {
    const parsed = JSON.parse(stdout)
    return parsed?.result?.dispatchId ?? parsed?.dispatchId ?? null
  } catch {
    return null
  }
}

function report({ results, context, truncated, failures }, options) {
  if (context.hold) {
    console.log('global hold is set: nothing transitions while it lasts (§4)')
  }
  for (const failure of failures) {
    console.log(`⚠ ${failure}`)
  }
  for (const { item, state, decision, mail, disposition } of results) {
    console.log(
      `#${item.number} ${state.stage} → ${decision.act}${decision.row ? ` (${decision.row})` : ''}: ${decision.note}`
    )
    if (disposition.forced) {
      console.log(`    pr-only forced by a guarded path: ${disposition.guarded.join(', ')}`)
    }
    if (mail) {
      console.log(`    mail ${item.owner?.name ?? options.bot}: ${mail.subject}`)
      console.log(
        `    record: ${mail.record ?? `(stop ${String(decision.stop)}: raise-stop's lines)`}`
      )
    }
  }
  if (truncated) {
    console.log('⚠ the board was cut off at the page bound; items past it were not read')
  }
  console.log(
    `(stall scan after ${String(WORKER_SILENCE_MINUTES)} min of silence; deadlines: deadline-scan)`
  )
}

/** One tick's lock: `O_EXCL` on a file that a dead tick's age reclaims. */
export function takeLock(loopDir, now, { lockMinutes = DEFAULTS.lockMinutes } = {}) {
  const path = join(loopDir, 'tick.lock')
  if (existsSync(path)) {
    const held = readJson(path)
    if (held?.at && now - Number(held.at) < lockMinutes * 60_000) {
      return null
    }
    // Older than the deadline: the tick that held it died, and a lock nobody reclaims is a stuck loop.
    rmSync(path, { force: true })
  }
  mkdirSync(loopDir, { recursive: true })
  writeFileSync(path, `${JSON.stringify({ at: now, pid: process.pid })}\n`, { flag: 'wx' })
  return path
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    process.stdout.write(usage())
    return 0
  }
  if (options.recordHead) {
    const dir = options.loopDir ?? join(gitCommonDir(), 'orca-loop')
    const report = storeHeadReport({
      dir,
      number: options.item,
      head: options.head,
      cheapChecks: options.cheapChecks,
      failing: options.failing
    })
    // The report is the head the loop acts on, so it is also the item's recorded advance.
    appendEvent(options.log ?? join(dir, 'events.jsonl'), {
      at: new Date().toISOString(),
      item: options.item,
      row: 'head-reported',
      act: 'record',
      actor: 'the session',
      status: null,
      stage: 'fix',
      stop: null,
      note: `cheap checks ${report.cheapChecks}`,
      head: report.head,
      disposition: null
    })
    console.log(
      `recorded ${String(options.item)} at ${report.head}: cheap checks ${report.cheapChecks}`
    )
    return 0
  }
  if (options.recordVerdict) {
    const stored = storeVerdictAnswer({
      dir: options.loopDir ?? join(gitCommonDir(), 'orca-loop'),
      head: options.head,
      number: options.item,
      answer: readFileSync(options.recordVerdict, 'utf8')
    })
    if (!stored.ok) {
      console.error(`loop-step: refusing the answer: ${stored.problem}`)
      return 2
    }
    console.log(
      `stored ${basename(stored.path)}: round ${String(stored.artifact.rounds)}, ${String(stored.artifact.findings.length)} finding(s)`
    )
    if (stored.warning) {
      console.log(`⚠ ${stored.warning}`)
    }
    return 0
  }
  const loopDir = options.loopDir ?? join(gitCommonDir(), 'orca-loop')
  // `--run-gates` queues two suites (~25 min), so its lock deadline is sized to that, not to a tick.
  const lockMinutes = options.runGates ? 60 : DEFAULTS.lockMinutes
  const lock = options.act ? takeLock(loopDir, Date.now(), { lockMinutes }) : null
  if (options.act && !lock) {
    console.log('another tick holds the lock; nothing to do')
    return 0
  }
  try {
    const plane = await planeResults(options)
    if (options.json) {
      process.stdout.write(`${JSON.stringify(summary(plane), null, 2)}\n`)
    } else {
      report(plane, options)
    }
    if (!options.act) {
      return 0
    }
    for (const entry of plane.results) {
      try {
        await actOn(entry, { options, context: plane.context })
      } catch (error) {
        // One item's failed act is that item's finding: the rest of the board still has to move.
        console.log(`⚠ #${String(entry.item.number)}: ${errorMessage(error)}`)
      }
    }
    return 0
  } finally {
    // Only a lock this process still holds is released: a tick that overran its deadline has been
    // reclaimed by another one, and deleting that tick's lock would let a third run start.
    if (lock && readJson(lock)?.pid === process.pid) {
      rmSync(lock, { force: true })
    }
  }
}

/** The JSON the caller gets: the decision, the write, and nothing this process only inferred. */
export function summary({ results, context, truncated, failures }) {
  return {
    head: context.head,
    hold: context.hold,
    truncated,
    failures,
    items: results.map(({ item, state, decision, mail, head }) => ({
      item: item.number,
      title: item.title,
      status: item.status,
      stage: state.stage,
      head,
      disposition: state.disposition,
      row: decision.row,
      act: decision.act,
      actor: decision.actor,
      nextStatus: decision.status,
      stop: decision.stop,
      note: decision.note,
      mail: mail ? { subject: mail.subject, record: mail.record } : null
    }))
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    process.exitCode = await main()
  } catch (error) {
    console.error(`loop-step: ${errorMessage(error)}`)
    process.exitCode = 2
  }
}

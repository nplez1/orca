#!/usr/bin/env node
// The pre-PR loop, as a total function of recorded state (bot-system-spec.md §4, §9 `loop-step`).
//
// Why a script: §4 says `loop-step` implements exactly its table, and the only way to hold a script to a
// table is to make the table the data it walks. `local/lib/loop-state-table.mjs` is that table, and
// `local/lib/loop-records.mjs` is what it reads. This file is the part that acts.
//
// What it may do (§2, §9): read the board, read the dispatch runs the items link, dispatch with
// `worker-start`, and mail the owning bot `--type status`. What it may not: write an item (§3 fact 1 —
// only a bot writes items), open with a model, or ask the owner. So every transition it wants leaves as
// one line in a status mail, and the bot records it verbatim.
//
//   node local/loop-step.mjs                     # read the board and print the next action per item
//   node local/loop-step.mjs --act                # do it: dispatch workers, mail the owning bots
//   node local/loop-step.mjs --item 12 --json     # one item, as JSON
//   node local/loop-step.mjs --record-verdict answer.md --head <sha>   # §6: store a verdict by SHA
//
// Dry by default on purpose: the mail and the dispatch are outward-facing and irreversible, so the
// ticker (§13) is the caller that passes `--act` and a human at a terminal sees the plan first.
//
// Exit: 0 for a report or a completed tick, 2 for a usage or environment problem. A tick that cannot read
// one item reports it and keeps going: a ticker that dies on one item stops watching every other one.

import { execFile, execFileSync, spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { resolvedGateCacheDir } from './gate-verdict-cache.mjs'
import {
  DEFAULT_ORCA,
  argvLine,
  botItemCommentLine,
  botItemSetLine,
  statusMail,
  withRecord
} from './lib/bot-status-mail.mjs'
import {
  appendEvent,
  buildState,
  countCaps,
  dispositionFor,
  issueStateOf,
  markerPath,
  parseItemList,
  parseWorkerShow,
  pullRequestOf,
  readEventLog,
  readGateMarkers,
  readHold,
  readJson,
  readVerdictArtifact,
  stageOf,
  storeVerdictAnswer,
  unwrapCliResult
} from './lib/loop-records.mjs'
import { WORKER_SILENCE_MINUTES, nextAction } from './lib/loop-state-table.mjs'
import { stopMail } from './lib/stop-causes.mjs'

const execFileAsync = promisify(execFile)

/** §10's numbers, and the few this file owns because §10 does not name them. */
export const DEFAULTS = {
  /** §2: the workflow monitor owns work items and is the only dispatcher. */
  bot: 'workflow-monitor',
  agent: 'claude',
  worktree: 'new-child',
  orca: DEFAULT_ORCA,
  /** §10's CI wait deadline, which is also the loop's patience with a red-then-green PR. */
  ciDeadlineMinutes: 90,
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
  --json          print the decisions as one JSON array
  --run-gates     run local/gate-unit.mjs and local/gate-lint.mjs (queued) instead of naming them
  --record-verdict <file> --head <sha>
                  parse a reviewer answer and store its verdict artifact by head SHA (§6)

Also: --orca <path>, --agent <agent>, --worktree <selector>, --log <path>, --loop-dir <path>, --help`
}

export function parseArgs(argv) {
  const options = {
    bot: DEFAULTS.bot,
    item: null,
    act: false,
    json: false,
    runGates: false,
    orca: DEFAULTS.orca,
    agent: DEFAULTS.agent,
    worktree: DEFAULTS.worktree,
    log: null,
    loopDir: null,
    recordVerdict: null,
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
    } else if (arg === '--head') {
      options.head = value()
    } else if (arg === '--help' || arg === '-h') {
      options.help = true
    } else {
      throw new Error(`unknown argument: ${arg}\n${usage()}`)
    }
  }
  if (options.item !== null && (!Number.isInteger(options.item) || options.item < 1)) {
    throw new Error(`--item takes an item number, got ${String(options.item)}`)
  }
  if (options.recordVerdict && !options.head) {
    throw new Error(
      '--record-verdict needs --head <sha>: §6 stores the verdict by the head it covered'
    )
  }
  return options
}

/** One shell word for a spec, so a title with a quote in it cannot end the file early. */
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

export function dispatchArgv({ decision, item, options }) {
  return [
    options.orca,
    'orchestration',
    'worker-start',
    '--spec-file',
    '-',
    '--agent',
    options.agent,
    '--worktree',
    options.worktree,
    '--item',
    String(item.number),
    '--name',
    `item-${item.number}-${decision.act}`,
    '--json'
  ]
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
export function mailFor({ decision, item, expectedVersion = null, evidence = [] }) {
  if (decision.stop !== null) {
    const stop = stopMail({
      id: decision.stop,
      number: item.number,
      expectedVersion,
      context: fit(`${decision.row}: ${decision.note}`, 200),
      evidence
    })
    return { subject: stop.subject, body: stop.body, record: stop.record }
  }
  const record = recordFor(decision, { number: item.number, expectedVersion })
  const lines = [
    `#${item.number} §4 "${decision.row ?? 'no row'}": ${decision.note}.`,
    '',
    `Stage ${decision.stage ?? '-'} · act ${decision.act} · actor ${decision.actor}`,
    ...(decision.also.length > 0 ? [`Also: ${decision.also.join(', ')}`] : []),
    ...(decision.recheck ? [`Re-check after acting: ${decision.recheck.join(', ')}`] : []),
    ...(decision.hold ? ['A merge hold belongs with this: merges stop until it clears.'] : []),
    ...evidence.map((line) => `- ${line}`)
  ]
  return {
    subject: `#${item.number} ${decision.act}: ${decision.row ?? 'no row'}`,
    body: withRecord(lines.join('\n'), record),
    record
  }
}

// -------------------------------------------------------------------- the tick

/**
 * A command fed on stdin. Why not `execFile` with `input`: that option belongs to the sync/spawn API, so an
 * async call would leave the child's stdin open and a CLI that reads it would hang the tick.
 */
function runWithInput(argv, input) {
  return new Promise((settle, fail) => {
    const child = spawn(argv[0], argv.slice(1), { stdio: ['pipe', 'pipe', 'pipe'] })
    let stderr = ''
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    child.on('error', fail)
    child.on('close', (code) => {
      if (code === 0) {
        settle()
      } else {
        fail(new Error(stderr.trim() || `exit ${String(code)}`))
      }
    })
    child.stdin.end(input)
  })
}

async function orcaJson(orca, args) {
  try {
    const { stdout } = await execFileAsync(orca, args, { encoding: 'utf8', maxBuffer: 1 << 26 })
    return unwrapCliResult(JSON.parse(stdout))
  } catch (error) {
    // A refused call exits 1 but still carries its reason as the JSON envelope on stdout, so the message a
    // caller needs is there rather than in the spawn error.
    const stdout = typeof error?.stdout === 'string' ? error.stdout.trim() : ''
    if (!stdout) {
      throw error
    }
    return unwrapCliResult(JSON.parse(stdout))
  }
}

export async function readBoard(options) {
  const items = []
  let cursor = null
  for (let page = 0; page < DEFAULTS.maxPages; page += 1) {
    const args = [
      'bot',
      'item',
      'list',
      '--bot',
      options.bot,
      '--all',
      '--limit',
      String(DEFAULTS.limit),
      '--json'
    ]
    if (cursor) {
      args.push('--cursor', cursor)
    }
    const listed = parseItemList(JSON.stringify(await orcaJson(options.orca, args)))
    items.push(...listed.items)
    cursor = listed.nextCursor
    if (!cursor) {
      return { items, truncated: false }
    }
  }
  // Never silently: a board cut off at the page bound is a report, not a clean board (§12).
  return { items, truncated: true }
}

function gitCommonDir() {
  return execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
    encoding: 'utf8'
  }).trim()
}

function gitHead() {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  } catch {
    return null
  }
}

function changedFilesAgainst(base) {
  try {
    return execFileSync('git', ['diff', '--name-only', `${base}...HEAD`], { encoding: 'utf8' })
      .split('\n')
      .filter(Boolean)
  } catch {
    return []
  }
}

/** The linked run's own records: silence, liveness, and whether a stop was already confirmed. */
export async function readWorkerFor(orca, item, now) {
  const dispatch = (item.links ?? []).find(
    (link) => link?.kind === 'dispatch' && (link.state === 'working' || link.state === 'unknown')
  )
  if (!dispatch) {
    return null
  }
  const links = (item.links ?? []).filter((link) => link?.kind === 'dispatch')
  try {
    const shown = parseWorkerShow(
      JSON.stringify(
        await orcaJson(orca, ['orchestration', 'worker-show', '--dispatch', dispatch.ref, '--json'])
      )
    )
    const seenAt = shown.lastObservedAt ?? dispatch.startedAt ?? item.lastActivityAt ?? now
    return {
      liveness: shown.waiting ? 'waiting' : (shown.liveness ?? 'unknown'),
      silentMinutes: Math.max(0, Math.round((now - seenAt) / 60_000)),
      livenessChecked: true,
      stopped: shown.state === 'stopped' || shown.status === 'stopped',
      // One re-dispatch is allowed (§4), so the first silent worker still has one left.
      redispatches: Math.max(0, links.length - 1),
      ask: null
    }
  } catch {
    // An unreadable worker is not evidence of success or failure (§ BotItemWorkerState).
    return {
      liveness: 'unknown',
      silentMinutes: 0,
      livenessChecked: false,
      stopped: false,
      redispatches: 0,
      ask: null
    }
  }
}

/** One item's full state, assembled from the records rather than from anything this process believes. */
export async function stateForItem({ item, options, context }) {
  const { commonDir, loopDir, head, events, hold, mergeHold, now } = context
  const pr = pullRequestOf(item.links)
  const artifact = readVerdictArtifact(loopDir, head)
  const baseRepro = readJson(
    markerPath(loopDir, 'base-repro', `${String(head ?? '').slice(0, 12)}.json`)
  )
  const baseReproVerdict = baseRepro?.verdict ?? null
  const gates = head
    ? {
        ...readGateMarkers({
          commonDir,
          cacheDir: resolvedGateCacheDir({ commonDir, gitDir: null, root: process.cwd() }),
          allowlistPath: join(process.cwd(), 'local/unit-known-red.json'),
          head
        }),
        baseRepro: baseReproVerdict,
        fixable: baseReproVerdict !== 'reproduces' && baseReproVerdict !== 'could-not-run'
      }
    : null
  const merge = pr ? readJson(markerPath(loopDir, 'merge', `${String(pr.number)}.json`)) : null
  const baseHealth = readJson(markerPath(loopDir, 'base-health.json')) ?? { red: false }
  const disposition = dispositionFor({
    doneMeans: item.doneMeans,
    changedFiles: changedFilesAgainst('origin/main')
  })
  return buildState({
    item,
    stage: stageOf({ item, artifact, gates, pr, merge }),
    head: head
      ? { sha: head, reported: Boolean(artifact), cheapChecks: artifact ? 'pass' : null }
      : null,
    artifact,
    gates,
    caps: countCaps(events, item.number, now),
    disposition: disposition.disposition,
    hold,
    mergeHold,
    issue: issueStateOf(item.links),
    ci: pr ? ciStateOf(pr) : null,
    worker: await readWorkerFor(options.orca, item, now),
    merged: pr?.state === 'merged',
    baseRed: baseHealth.red === true,
    changedFiles: disposition.guarded
  })
}

function ciStateOf(pr) {
  // The board's PR line is display text, so only an explicit state is taken from it; a real CI verdict
  // comes from `gh pr checks` in `merge-if-ready` (§9), which is where the named checks live.
  return pr.checks === null || pr.checks === undefined ? 'pending' : checksWordOf(pr.checks)
}

function checksWordOf(checks) {
  const text = String(checks).toLowerCase()
  if (text.includes('fail') || text.includes('red')) {
    return 'red'
  }
  if (text.includes('pass') || text.includes('green') || text.includes('success')) {
    return 'green'
  }
  return 'pending'
}

async function planeResults(options) {
  const now = Date.now()
  const commonDir = gitCommonDir()
  const loopDir = options.loopDir ?? join(commonDir, 'orca-loop')
  const context = {
    commonDir,
    loopDir,
    logPath: options.log ?? markerPath(loopDir, 'events.jsonl'),
    head: gitHead(),
    events: readEventLog(options.log ?? markerPath(loopDir, 'events.jsonl')),
    hold: readHold(markerPath(loopDir, 'hold.json')),
    mergeHold: readHold(markerPath(loopDir, 'merge-hold.json')),
    now
  }
  const results = []
  const failures = []
  let board = { items: [], truncated: false }
  try {
    board = await readBoard(options)
  } catch (error) {
    // §3 fact 5's rule for a botless command: the error is the finding, not the exit code. A ticker that
    // exits non-zero because the CLI was busy stops watching everything else on the board.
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
      const state = await stateForItem({ item, options, context })
      const decision = nextAction(state)
      const mail =
        decision.act === 'none'
          ? null
          : mailFor({ decision, item, evidence: evidenceFor(item, state) })
      results.push({ item, state, decision, mail })
    } catch (error) {
      failures.push(`#${String(item.number)}: ${errorMessage(error)}`)
    }
  }
  return { results, context, truncated: board.truncated, failures }
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

/** What the mail cites, so the bot records a transition with its evidence rather than a bare line. */
function evidenceFor(item, state) {
  return [
    `status ${item.status}, stage ${state.stage}, disposition ${state.disposition ?? '(unrecorded)'}`,
    state.head?.sha ? `head ${state.head.sha}` : null,
    state.verdict
      ? `verdict R${String(state.verdict.rounds)} on ${String(state.verdict.head).slice(0, 10)}`
      : null,
    state.gates?.problem ? `gates: ${state.gates.problem}` : null,
    ...state.changedFiles.slice(0, 5).map((file) => `guarded path touched: ${file}`)
  ].filter(Boolean)
}

async function actOn({ item, state, decision, mail }, { options, context }) {
  appendEvent(context.logPath, {
    at: new Date(context.now).toISOString(),
    item: item.number,
    row: decision.row,
    act: decision.act,
    actor: decision.actor,
    status: decision.status,
    stage: decision.stage,
    stop: decision.stop,
    note: decision.note,
    head: context.head,
    disposition: state.disposition
  })
  if (mail) {
    const sent = statusMail({
      to: item.owner?.name ?? options.bot,
      item: item.number,
      subject: mail.subject,
      body: mail.body,
      orca: options.orca
    })
    await runWithInput(sent.argv, sent.body)
  }
  if (DISPATCHABLE.has(decision.act)) {
    const argv = dispatchArgv({ decision, item, options })
    await runWithInput(argv, taskSpec({ item, decision, disposition: state.disposition }))
  }
  if (decision.act === 'gates' && options.runGates) {
    for (const script of ['local/gate-unit.mjs', 'local/gate-lint.mjs']) {
      await execFileAsync('orca-queue', ['node', script], { encoding: 'utf8' })
    }
  }
}

function report({ results, context, truncated, failures }, options) {
  if (context.hold) {
    console.log('global hold is set: nothing transitions while it lasts (§4)')
  }
  for (const failure of failures) {
    console.log(`⚠ ${failure}`)
  }
  for (const { item, state, decision, mail } of results) {
    console.log(
      `#${item.number} ${state.stage} → ${decision.act}${decision.row ? ` (${decision.row})` : ''}: ${decision.note}`
    )
    if (mail) {
      console.log(`    mail ${item.owner?.name ?? options.bot}: ${mail.subject}`)
      console.log(
        `    record: ${mail.record ?? `(stop ${String(decision.stop)}: raise-stop's line)`}`
      )
    }
    if (DISPATCHABLE.has(decision.act)) {
      console.log(`    dispatch: ${argvLine(dispatchArgv({ decision, item, options }))}`)
    }
  }
  if (truncated) {
    console.log('⚠ the board was cut off at the page bound; items past it were not read')
  }
  console.log(
    `(stall scan after ${String(WORKER_SILENCE_MINUTES)} min of silence; deadlines: deadline-scan)`
  )
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    process.stdout.write(usage())
    return 0
  }
  if (options.recordVerdict) {
    const stored = storeVerdictAnswer({
      dir: options.loopDir ?? join(gitCommonDir(), 'orca-loop'),
      head: options.head,
      answer: readFileSync(options.recordVerdict, 'utf8')
    })
    if (!stored.ok) {
      console.error(`loop-step: refusing the answer: ${stored.problem}`)
      return 2
    }
    console.log(`stored ${basename(stored.path)}: ${stored.artifact.findings.length} finding(s)`)
    if (stored.warning) {
      console.log(`⚠ ${stored.warning}`)
    }
    return 0
  }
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
    if (entry.decision.act !== 'none') {
      await actOn(entry, { options, context: plane.context })
    }
  }
  return 0
}

/** The JSON the caller gets: the decision, the write, and nothing this process only inferred. */
export function summary({ results, context, truncated, failures }) {
  return {
    head: context.head,
    hold: context.hold,
    truncated,
    failures,
    items: results.map(({ item, state, decision, mail }) => ({
      item: item.number,
      title: item.title,
      status: item.status,
      stage: state.stage,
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
    console.error(`loop-step: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 2
  }
}

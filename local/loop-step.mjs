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

import { execFile, execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { resolvedGateCacheDir } from './gate-verdict-cache.mjs'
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
import { readIssue, readPullRequest } from './lib/gh-reads.mjs'
import {
  alreadyActed,
  appendEvent,
  artifactFor,
  buildState,
  ciState,
  countCaps,
  dispositionFor,
  issueLinkOf,
  itemHead,
  markerPath,
  parseItemList,
  parseWorkerShow,
  pullRequestOf,
  readEventLog,
  readGateMarkers,
  readHold,
  readJson,
  stageOf,
  storeVerdictAnswer,
  workerFacts
} from './lib/loop-records.mjs'
import { WORKER_SILENCE_MINUTES, nextAction } from './lib/loop-state-table.mjs'

const execFileAsync = promisify(execFile)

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
  --json          print the decisions as one JSON array
  --run-gates     run local/gate-unit.mjs and local/gate-lint.mjs (queued) instead of naming them
  --record-verdict <file> --head <sha> --item <n>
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
  requireItemNumber(options, '--item')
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

async function orcaJson(orca, args) {
  try {
    const { stdout } = await execFileAsync(orca, args, { encoding: 'utf8', maxBuffer: 1 << 26 })
    return JSON.parse(stdout)
  } catch (error) {
    // A refused call exits 1 but still carries its reason as the JSON envelope on stdout.
    const stdout = typeof error?.stdout === 'string' ? error.stdout.trim() : ''
    if (!stdout) {
      throw error
    }
    return JSON.parse(stdout)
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

export function gitHead() {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  } catch {
    return null
  }
}

/** The files a revision changes against the fork base, or null when git cannot answer (§5 refuses a guess). */
export function changedFilesAgainst(revision, base = 'origin/main') {
  if (!revision) {
    return null
  }
  try {
    const out = execFileSync('git', ['diff', '--name-only', `${base}...${revision}`], {
      encoding: 'utf8',
      maxBuffer: 1 << 24
    })
    return out.split('\n').filter(Boolean)
  } catch {
    return null
  }
}

/** The linked worker's own records: silence, liveness, and the park that is healthy rather than stalled. */
export async function readWorkerFor(orca, item, now) {
  const dispatch = (item.links ?? []).findLast((link) => link?.kind === 'dispatch')
  if (!dispatch) {
    return null
  }
  const ref = dispatch.latest ?? dispatch.ref
  try {
    const shown = parseWorkerShow(
      JSON.stringify(
        await orcaJson(orca, ['orchestration', 'worker-show', '--dispatch', ref, '--json'])
      )
    )
    return { ...workerFacts({ shown, link: dispatch, now }), ref }
  } catch {
    // An unreadable worker is not evidence of success or failure, so nothing about it is asserted.
    return {
      liveness: 'unverifiable',
      dead: false,
      silentMinutes: 0,
      livenessChecked: false,
      seek: ref,
      ask: null
    }
  }
}

/** One item's state, assembled from the records rather than from anything this process believes. */
export async function stateForItem({ item, options, context }) {
  const { commonDir, loopDir, events, hold, mergeHold, now } = context
  const head = itemHead(events, item.number) ?? options.head ?? null
  if (!head) {
    return { state: null, disposition: null, head: null }
  }
  const pr = pullRequestOf(item.links)
  const live = pr ? readPullRequest(pr.ref) : null
  const artifact = artifactFor({ dir: loopDir, events, number: item.number }) ?? null
  const changed = changedFilesAgainst(head)
  const sinceArtifact =
    artifact?.head && artifact.head !== head ? changedFilesAgainst(head, artifact.head) : changed
  const baseRepro = readJson(markerPath(loopDir, 'base-repro', `${String(head).slice(0, 12)}.json`))
  const baseReproVerdict = baseRepro?.verdict ?? null
  const gates = readGateMarkers({
    commonDir,
    cacheDir: resolvedGateCacheDir({ commonDir, gitDir: null, root: process.cwd() }),
    allowlistPath: join(process.cwd(), 'local/unit-known-red.json'),
    head
  })
  const merge = pr ? readJson(markerPath(loopDir, 'merge', String(pr.number))) : null
  const baseHealth = readJson(markerPath(loopDir, 'base-health.json')) ?? { red: false }
  const issue = issueLinkOf(item.links)
  const issueRead = issue ? readIssue(issue.ref) : null
  const disposition = dispositionFor({ doneMeans: item.doneMeans, changedFiles: changed })
  const state = buildState({
    item,
    stage: stageOf({ item, artifact, gates, pr: live ?? pr, merge }),
    head: {
      sha: head,
      reported: Boolean(artifact),
      // A head with no artifact has no cheap-check verdict: "not run" is not "passed".
      cheapChecks: artifact ? 'pass' : null
    },
    artifact,
    changedSinceArtifact: sinceArtifact,
    gates: gates
      ? {
          ...gates,
          baseRepro: baseReproVerdict,
          fixable: baseReproVerdict !== 'reproduces' && baseReproVerdict !== 'could-not-run'
        }
      : null,
    caps: countCaps(events, item.number, now),
    disposition: disposition.disposition,
    hold,
    mergeHold,
    issue: issueState(issueRead),
    ci: live?.checks ? ciState(live.checks) : null,
    ciFailing: (live?.checks ?? [])
      .filter((check) => String(check.state ?? '').toUpperCase() === 'FAILURE')
      .map((check) => String(check.name ?? 'a check')),
    base: {
      // GitHub's own two words: BEHIND is "the base moved", DIRTY is "it conflicts" (§4's rows).
      moved: live?.mergeStateStatus === 'BEHIND',
      conflict: live?.mergeStateStatus === 'DIRTY',
      conflictCount: (events ?? []).filter(
        (row) => row?.item === item.number && row.conflict === true
      ).length
    },
    worker: await readWorkerFor(options.orca, item, now),
    merged: live?.state === 'merged' || pr?.state === 'merged',
    baseRed: baseHealth.red === true
  })
  // §4's stall row allows exactly one re-dispatch, and the count comes from the log rather than links.
  if (state.worker) {
    state.worker = { ...state.worker, redispatches: state.caps.workerRetries ?? 0 }
  }
  return { state, disposition, head }
}

function issueState(read) {
  if (!read) {
    return 'open'
  }
  if (read.state === 'closed') {
    return 'closed'
  }
  const pipeline = ['agent:auto', 'agent:pr']
  return read.labels.some((label) => pipeline.includes(label)) ? 'open' : 'unlabelled'
}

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
  const context = {
    commonDir,
    loopDir,
    logPath,
    head: gitHead(),
    events: readEventLog(logPath),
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
      const decision = nextAction(state)
      if (
        decision.act === 'none' ||
        alreadyActed(context.events, { item: item.number, row: decision.row, head })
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

async function actOn({ item, state, decision, mail, disposition, head }, { options, context }) {
  const artefacts = []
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
    const spec =
      decision.act === 'review'
        ? reviewSpec({ item, head: state.head })
        : taskSpec({ item, decision, disposition })
    const sent = await runWithInput(argv, spec)
    artefacts.push(linkLine({ dispatchId: dispatchIdOf(sent.stdout), number: item.number }))
    if (artefacts.at(-1)) {
      // The link the platform refuses a botless script, mailed to the bot that may make it.
      const link = statusMail({
        to: item.owner?.name ?? options.bot,
        item: item.number,
        subject: `#${item.number} link the dispatch`,
        body: withRecord(
          `The dispatch for ${decision.row} started as ${dispatchIdOf(sent.stdout) ?? '(no id in the receipt)'}.`,
          [artefacts.at(-1)]
        ),
        orca: options.orca
      })
      await runWithInput(link.argv, link.body)
    }
  }
  if (decision.act === 'gates' && options.runGates) {
    for (const script of ['local/gate-unit.mjs', 'local/gate-lint.mjs']) {
      // A red gate is the normal case, so its non-zero exit is a result and not a thrown tick.
      try {
        await runWithInput(['orca-queue', 'node', script], '')
      } catch (error) {
        console.log(`⚠ ${script}: ${errorMessage(error)}`)
      }
    }
  }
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
    head,
    disposition: state.disposition,
    conflict: state.base?.conflict === true
  })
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
  const lock = options.act ? takeLock(loopDir, Date.now()) : null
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
    if (lock) {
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

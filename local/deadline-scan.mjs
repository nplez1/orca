#!/usr/bin/env node
// The deadlines (bot-system-spec.md §4 `deadline-scan`, §10's numbers, §3 fact 5's heartbeats).
//
// Why one scanner and one table: a deadline that only one script knows about is a deadline nobody can
// audit, and every one of these has the same shape — a recorded timestamp, a §10 number, and a finding
// when the gap is wider. So the table is data: each row names its clock, its number, and how to read it.
//
//   node local/deadline-scan.mjs                    # report what is overdue
//   node local/deadline-scan.mjs --send              # mail each finding
//   node local/deadline-scan.mjs --stamp gh-precheck # the heartbeat a precheck writes
//
// The heartbeat half is §3 fact 5: a precheck passes only on exit 0, and any other exit is a silent
// `skipped_precheck` — so a precheck stamps a file when it *finishes*, whatever it exited with, and this
// scans for the stamp that stopped arriving. Note the `;`: `&&` would skip the stamp on a non-zero exit, so
// a precheck that fails every time would look like one that never runs.
//
//   <precheck>; node local/deadline-scan.mjs --stamp gh-precheck --code $?
//
// Stamps are `<dir>/<name>.json` = `{ name, at, exitCode }`, under `<common git dir>/orca-loop/precheck/`
// unless `--stamp-dir` says otherwise, so they travel with the repository rather than with a process.
//
// A detector must be a botless command (§3 fact 7: a bot-targeted automation is refused while its bot is
// paused), which is exactly the state this scans for — so nothing here dispatches, asks, or writes an
// item. Findings leave as `--type status` mail (§3 fact 4) to the bot that owns the work, or to
// `--alert-bot` for a finding about a bot itself: a paused bot's own mail is held (§3 fact 6), so mailing
// it its own alarm is the one delivery that is guaranteed not to arrive.
//
// Exit: 0 when the scan completed — findings are the output, not the status (§3 fact 5: an error exits 0
// and carries the error as the finding). 2 only for a usage mistake, which no automation runs.

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { statusMail } from './lib/bot-status-mail.mjs'
import {
  DEFAULTS,
  EXPECTED_PRECHECKS,
  dueFindings,
  findingMail,
  readSent,
  recordSent,
  scan
} from './lib/deadline-rows.mjs'
import { readJson, unwrapCliResult } from './lib/marker-files.mjs'
import { readHold, resolveStateRoot } from './lib/bot-state.mjs'
import { parseItemList, workerFacts } from './lib/loop-records.mjs'

export {
  DEFAULTS,
  EXPECTED_PRECHECKS,
  SCAN_ROWS,
  dueFindings,
  findingMail,
  readSent,
  recordSent,
  scan,
  sentKey,
  wakerKind
} from './lib/deadline-rows.mjs'

export function usage() {
  return `usage: node local/deadline-scan.mjs [--bot <name>] [--send] [--json] [--stamp <name>]

  --bot <name>          whose board to scan (default ${DEFAULTS.bot})
  --send                mail each finding; without it the scan only reports
  --json                print the findings as JSON
  --stamp <name>        write this precheck's heartbeat and exit (the precheck's last step)
  --code <n>            the exit code the stamp records (default 0)
  --expect <name>       expect this precheck's heartbeat; repeatable, and it replaces the default
                        (default ${EXPECTED_PRECHECKS.join(', ')})
  --alert-bot <name>    who hears about a bot itself (default ${DEFAULTS.alertBot}: a paused bot's own
                        mail is held)
  --loop-dir <path>     where the markers, stamps and the sent-record live
  --worker-minutes <n>  worker silence before the stall scan (default ${String(DEFAULTS.workerSilenceMinutes)})
  --ci-minutes <n>      the CI wait deadline (default ${String(DEFAULTS.ciWaitMinutes)})
  --precheck-minutes <n>  a heartbeat older than this is stale (default ${String(DEFAULTS.stalePrecheckMinutes)})
  --idle-minutes <n>    a bot that has not touched moving work this long is idle (default ${String(DEFAULTS.idleBotMinutes)})
  --repeat-minutes <n>  stay quiet about the same finding this long (default ${String(DEFAULTS.repeatMinutes)})
  --orca <path>         the CLI to call (default ${DEFAULTS.orca})
  --help`
}

export function parseArgs(argv) {
  const options = {
    bot: DEFAULTS.bot,
    alertBot: DEFAULTS.alertBot,
    send: false,
    json: false,
    stamp: null,
    code: 0,
    expect: null,
    loopDir: null,
    stampDir: null,
    orca: DEFAULTS.orca,
    thresholds: {
      workerSilenceMinutes: DEFAULTS.workerSilenceMinutes,
      ciWaitMinutes: DEFAULTS.ciWaitMinutes,
      needsYouResurfaceDays: DEFAULTS.needsYouResurfaceDays,
      stalePrecheckMinutes: DEFAULTS.stalePrecheckMinutes,
      idleBotMinutes: DEFAULTS.idleBotMinutes,
      repeatMinutes: DEFAULTS.repeatMinutes
    },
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
    const number = (target, { integer = false } = {}) => {
      const parsed = Number(value())
      if (!Number.isFinite(parsed) || parsed < 0 || (integer && !Number.isInteger(parsed))) {
        throw new Error(`${arg} takes a non-negative ${integer ? 'integer' : 'number'}`)
      }
      options.thresholds[target] = parsed
    }
    if (arg === '--bot') {
      options.bot = value()
    } else if (arg === '--alert-bot') {
      options.alertBot = value()
    } else if (arg === '--send') {
      options.send = true
    } else if (arg === '--json') {
      options.json = true
    } else if (arg === '--stamp') {
      options.stamp = value()
    } else if (arg === '--code') {
      const parsed = Number(value())
      if (!Number.isInteger(parsed)) {
        throw new Error('--code takes the exit code the precheck returned')
      }
      options.code = parsed
    } else if (arg === '--expect') {
      // Why replace rather than append: `--expect x` means "watch x", and a list that silently also watches
      // the defaults would alarm about a precheck this host does not run.
      options.expect = [...(options.expect ?? []), value()]
    } else if (arg === '--loop-dir') {
      options.loopDir = value()
    } else if (arg === '--stamp-dir') {
      options.stampDir = value()
    } else if (arg === '--orca') {
      options.orca = value()
    } else if (arg === '--worker-minutes') {
      number('workerSilenceMinutes')
    } else if (arg === '--ci-minutes') {
      number('ciWaitMinutes')
    } else if (arg === '--precheck-minutes') {
      number('stalePrecheckMinutes')
    } else if (arg === '--idle-minutes') {
      number('idleBotMinutes')
    } else if (arg === '--repeat-minutes') {
      number('repeatMinutes')
    } else if (arg === '--help' || arg === '-h') {
      options.help = true
    } else {
      throw new Error(`unknown argument: ${arg}\n${usage()}`)
    }
  }
  options.expect = options.expect ?? [...EXPECTED_PRECHECKS]
  return options
}

// ---------------------------------------------------------------- the reads

export function stampPath(dir, name) {
  return join(dir, `${name}.json`)
}

export function writeStamp(dir, name, { now = Date.now(), exitCode = 0 } = {}) {
  mkdirSync(dir, { recursive: true })
  const stamp = { name, at: now, exitCode }
  writeFileSync(stampPath(dir, name), `${JSON.stringify(stamp)}\n`)
  return stamp
}

export function readStamps(dir) {
  const stamps = new Map()
  if (!existsSync(dir)) {
    return stamps
  }
  for (const entry of readdirSync(dir)) {
    if (!entry.endsWith('.json')) {
      continue
    }
    const parsed = readJson(join(dir, entry))
    if (parsed?.name && Number.isFinite(Number(parsed.at))) {
      stamps.set(String(parsed.name), parsed)
    }
  }
  return stamps
}

function gitCommonDir() {
  const result = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
    encoding: 'utf8'
  })
  return result.status === 0 ? result.stdout.trim() : null
}

function orcaJson(orca, args) {
  const result = spawnSync(orca, args, { encoding: 'utf8', maxBuffer: 1 << 26 })
  const stdout = String(result.stdout ?? '').trim()
  if (!stdout) {
    // A refused call exits 1 and still puts its reason in the JSON envelope, so stderr is the last resort.
    throw new Error(
      result.stderr?.trim() || `the CLI exited ${String(result.status)} with no output`
    )
  }
  return unwrapCliResult(JSON.parse(stdout))
}

/** Every open item, paged: the overdue ones are the oldest, so a first page is the wrong page (§12). */
function readBoard(orca, bot, { limit = 100, maxPages = 5 } = {}) {
  const items = []
  let cursor = null
  for (let page = 0; page < maxPages; page += 1) {
    const listed = orcaJson(orca, [
      'bot',
      'item',
      'list',
      '--bot',
      bot,
      '--limit',
      String(limit),
      '--json',
      ...(cursor ? ['--cursor', cursor] : [])
    ])
    items.push(...parseItemList(JSON.stringify(listed)).items)
    cursor = typeof listed?.nextCursor === 'string' ? listed.nextCursor : null
    if (!cursor) {
      return { items, truncated: false }
    }
  }
  return { items, truncated: true }
}

function readBot(orca, bot) {
  const listed = orcaJson(orca, ['bot', 'list', '--json'])
  const bots = Array.isArray(listed?.bots) ? listed.bots : []
  return bots.find((entry) => entry?.name === bot || entry?.id === bot) ?? null
}

/** Every linked run's live state, so one stall row reads all of them without a second read per item. */
function readWorkers(orca, items) {
  const workers = new Map()
  const now = Date.now()
  for (const item of items) {
    const link = (item.links ?? []).findLast((entry) => entry?.kind === 'dispatch')
    if (!link) {
      continue
    }
    try {
      const shown = orcaJson(orca, [
        'orchestration',
        'worker-show',
        '--dispatch',
        link.latest ?? link.ref,
        '--full',
        '--json'
      ])
      const parsed = {
        state: shown?.worker?.state ?? null,
        liveness: shown?.projection?.liveness?.verdict ?? null,
        lastObservedAt: shown?.projection?.evidence?.lastObservedAt ?? null,
        waiting: Boolean(shown?.observation?.agentWait)
      }
      workers.set(item.number, workerFacts({ shown: parsed, link, now }))
    } catch {
      // Unreadable is not evidence either way: `livenessChecked: false` keeps the row quiet.
      workers.set(item.number, {
        liveness: 'unverifiable',
        dead: false,
        livenessChecked: false,
        silentMinutes: 0,
        seek: null
      })
    }
  }
  return workers
}

function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    process.stdout.write(usage())
    return 0
  }
  const commonDir = gitCommonDir()
  const loopDir = options.loopDir ?? (commonDir ? join(commonDir, 'orca-loop') : null)
  const stampDir = options.stampDir ?? (loopDir ? join(loopDir, 'precheck') : null)
  if (options.stamp) {
    if (!stampDir) {
      throw new Error('no git dir to keep stamps under; pass --stamp-dir')
    }
    const stamp = writeStamp(stampDir, options.stamp, { exitCode: options.code })
    process.stdout.write(`stamped ${stamp.name} at ${new Date(stamp.at).toISOString()}\n`)
    return 0
  }
  if (!loopDir) {
    throw new Error('no git dir to read markers from; pass --loop-dir')
  }

  const findings = []
  const failures = []
  let items = []
  let board = { items: [], truncated: false }
  try {
    board = readBoard(options.orca, options.bot)
    items = board.items
  } catch (error) {
    failures.push(couldNot('read the board', error))
  }
  let bot = null
  let botUnknown = false
  try {
    bot = readBot(options.orca, options.bot)
  } catch (error) {
    // An unreadable roster says nothing about whether the bot exists, so the row is not allowed to fire.
    botUnknown = true
    failures.push(couldNot('read bot liveness', error))
  }
  // An unreadable worker map is not "no workers": the rows say so themselves.
  let workers = new Map()
  try {
    workers = readWorkers(options.orca, items)
  } catch (error) {
    failures.push(couldNot('read the linked runs', error))
  }
  const hold = readHold(resolveStateRoot())
  findings.push(
    ...scan({
      items,
      bot,
      botUnknown,
      workers,
      stamps: readStamps(stampDir),
      expectBot: options.bot,
      expect: options.expect,
      thresholds: options.thresholds
    })
  )
  if (board.truncated) {
    failures.push('the board was cut off at the page bound; older items were not scanned')
  }

  const due = dueFindings({
    findings,
    sent: readSent(loopDir),
    now: Date.now(),
    thresholds: options.thresholds
  })
  if (options.json) {
    process.stdout.write(
      `${JSON.stringify({ findings: due, held: findings.length - due.length, failures, hold }, null, 2)}\n`
    )
  } else {
    if (hold) {
      console.log('global hold is set; findings still leave, transitions do not (§4)')
    }
    for (const failure of failures) {
      console.log(`⚠ ${failure}`)
    }
    for (const finding of due) {
      console.log(
        `${finding.row}${finding.item === null ? '' : ` #${String(finding.item)}`}: ${finding.detail}`
      )
    }
    if (due.length === 0 && failures.length === 0) {
      console.log('nothing is overdue')
    }
  }

  if (!options.send) {
    return 0
  }
  // §3 fact 5: an error is the finding, and a finding nobody is told about is the silent skip this
  // scanner exists to expose — so the failures are mailed to the alert bot as well, through the same quiet
  // period the rows get: a board this host cannot read is one mail, not one per tick.
  const failureFindings = failures.map(scanFailure)
  const dueFailureKeys = new Set(
    dueFindings({
      findings: failureFindings,
      sent: readSent(loopDir),
      now: Date.now(),
      thresholds: options.thresholds
    }).map((finding) => finding.key)
  )
  const delivered = []
  for (const finding of failureFindings) {
    if (!dueFailureKeys.has(finding.key)) {
      continue
    }
    const sent = statusMail({
      to: options.alertBot,
      subject: 'deadline-scan: the scan could not finish',
      body: `${finding.detail}\n`,
      orca: options.orca
    })
    const result = spawnSync(sent.argv[0], sent.argv.slice(1), {
      input: sent.body,
      encoding: 'utf8'
    })
    if (result.status === 0) {
      delivered.push(finding)
    }
  }
  for (const failure of failures) {
    console.log(`⚠ ${failure}`)
  }
  const byNumber = new Map(items.map((item) => [item.number, item]))
  for (const finding of due) {
    const mail = findingMail({
      finding,
      bot: options.bot,
      alertBot: options.alertBot,
      item: finding.item === null ? null : byNumber.get(finding.item),
      orca: options.orca,
      held: hold
    })
    const sent = statusMail({
      to: mail.to,
      item: finding.item ?? undefined,
      subject: mail.subject,
      body: mail.body,
      orca: options.orca
    })
    const result = spawnSync(sent.argv[0], sent.argv.slice(1), {
      input: sent.body,
      encoding: 'utf8'
    })
    if (result.status !== 0) {
      // §3 fact 5: an error is the finding, and the exit stays 0 so the automation is not skipped
      // silently. It is *not* recorded as sent, so the next tick tries again rather than staying quiet.
      console.log(
        `⚠ could not mail "${mail.subject}": ${result.stderr?.trim() || String(result.status)}`
      )
      continue
    }
    delivered.push(finding)
  }
  recordSent({ dir: loopDir, findings: delivered })
  return 0
}

function couldNot(what, error) {
  return `could not ${what}: ${error instanceof Error ? error.message : String(error)}`
}

/**
 * A scan failure as a finding, so it goes through the same quiet period as the rows. The key is the whole
 * message because a failure has no row and no item: two different unreadable reads are two findings.
 */
function scanFailure(detail) {
  return { row: 'scan-failure', item: null, key: detail, detail, stop: null }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    process.exitCode = main()
  } catch (error) {
    console.error(`deadline-scan: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 2
  }
}

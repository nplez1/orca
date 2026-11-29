#!/usr/bin/env node
// The deadlines (bot-system-spec.md §4 `deadline-scan`, §10's numbers, §3 fact 5's heartbeats).
//
// Why one scanner and one table: a deadline that only one script knows about is a deadline nobody can
// audit, and every one of these has the same shape — a recorded timestamp, a §10 number, and a finding
// when the gap is wider. So the table is data: each row names its clock, its number, and how to read it.
//
//   node local/deadline-scan.mjs                    # report what is overdue
//   node local/deadline-scan.mjs --send              # mail each finding to the owning bot
//   node local/deadline-scan.mjs --stamp gh-precheck # the heartbeat a precheck writes
//
// The heartbeat half is §3 fact 5: a precheck passes only on exit 0, and any other exit is a silent
// `skipped_precheck` — so a precheck stamps a file when it completes and this scans for the stamp that
// stopped arriving. A precheck command therefore ends with:
//
//   <precheck> && node local/deadline-scan.mjs --stamp gh-precheck
//
// Stamps are `<dir>/<name>.json` = `{ name, at, exitCode }`, under `<common git dir>/orca-loop/precheck/`
// unless `--stamp-dir` says otherwise, so they travel with the repository rather than with a process.
//
// A detector must be a botless command (§3 fact 7: a bot-targeted automation is refused while its bot is
// paused), which is exactly the state this scans for — so nothing here dispatches, asks, or writes an
// item. Findings leave as `--type status` mail (§3 fact 4), and a stop-worthy one is raised through
// `local/lib/stop-causes.mjs` so its option set is §7's, not a second one.
//
// Exit: 0 always when the scan completed — findings are the output, not the status (§3 fact 5: an error
// exits 0 and carries the error as the finding). 2 for a usage problem, which no automation runs.

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { DEFAULT_ORCA, statusMail } from './lib/bot-status-mail.mjs'
import { readHold, readJson, unwrapCliResult } from './lib/marker-files.mjs'
import { stopMail } from './lib/stop-causes.mjs'

/**
 * §10's numbers where it has one, and the two it does not, said out loud. `stalePrecheckMinutes` is the
 * script's own because §10 does not name a precheck cadence; `idleBotMinutes` is the same, because §10
 * names a `needs-you` resurface interval but no clock for a bot that has stopped touching its work.
 */
export const DEFAULTS = {
  workerSilenceMinutes: 20,
  ciWaitMinutes: 90,
  needsYouResurfaceDays: 3,
  stalePrecheckMinutes: 45,
  idleBotMinutes: 120,
  orca: DEFAULT_ORCA,
  bot: 'workflow-monitor'
}

/** The prechecks whose heartbeats are watched. A precheck not in this list is not expected, not stale. */
export const EXPECTED_PRECHECKS = ['gh-precheck']

export function usage() {
  return `usage: node local/deadline-scan.mjs [--bot <name>] [--send] [--json] [--stamp <name>]

  --bot <name>          whose board to scan (default ${DEFAULTS.bot})
  --send                mail each finding; without it the scan only reports
  --json                print the findings as JSON
  --stamp <name>        write this precheck's heartbeat and exit (the precheck's last step)
  --expect <name>       expect this precheck's heartbeat; repeatable (default ${EXPECTED_PRECHECKS.join(', ')})
  --loop-dir <path>     where the markers and the stamps live
  --worker-minutes <n>  worker silence before the stall scan (default ${String(DEFAULTS.workerSilenceMinutes)})
  --ci-minutes <n>      the CI wait deadline (default ${String(DEFAULTS.ciWaitMinutes)})
  --precheck-minutes <n>  a heartbeat older than this is stale (default ${String(DEFAULTS.stalePrecheckMinutes)})
  --idle-minutes <n>    a bot that has not touched moving work for this long is idle (default ${String(DEFAULTS.idleBotMinutes)})
  --orca <path>          the CLI to call (default ${DEFAULTS.orca})
  --help`
}

export function parseArgs(argv) {
  const options = {
    bot: DEFAULTS.bot,
    send: false,
    json: false,
    stamp: null,
    expect: [...EXPECTED_PRECHECKS],
    loopDir: null,
    stampDir: null,
    orca: DEFAULTS.orca,
    thresholds: {
      workerSilenceMinutes: DEFAULTS.workerSilenceMinutes,
      ciWaitMinutes: DEFAULTS.ciWaitMinutes,
      needsYouResurfaceDays: DEFAULTS.needsYouResurfaceDays,
      stalePrecheckMinutes: DEFAULTS.stalePrecheckMinutes,
      idleBotMinutes: DEFAULTS.idleBotMinutes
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
    const minutes = (target) => {
      const parsed = Number(value())
      if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new Error(`${arg} takes a positive number of minutes`)
      }
      options.thresholds[target] = parsed
    }
    if (arg === '--bot') {
      options.bot = value()
    } else if (arg === '--send') {
      options.send = true
    } else if (arg === '--json') {
      options.json = true
    } else if (arg === '--stamp') {
      options.stamp = value()
    } else if (arg === '--expect') {
      options.expect.push(value())
    } else if (arg === '--loop-dir') {
      options.loopDir = value()
    } else if (arg === '--stamp-dir') {
      options.stampDir = value()
    } else if (arg === '--orca') {
      options.orca = value()
    } else if (arg === '--worker-minutes') {
      minutes('workerSilenceMinutes')
    } else if (arg === '--ci-minutes') {
      minutes('ciWaitMinutes')
    } else if (arg === '--precheck-minutes') {
      minutes('stalePrecheckMinutes')
    } else if (arg === '--idle-minutes') {
      minutes('idleBotMinutes')
    } else if (arg === '--help' || arg === '-h') {
      options.help = true
    } else {
      throw new Error(`unknown argument: ${arg}\n${usage()}`)
    }
  }
  return options
}

// ---------------------------------------------------------------- the predicate table

/** `CI on #47193; a wait wakes me` — the waker an item names, as the four kinds §8's examples carry. */
export function wakerKind(wait) {
  const text = String(wait?.text ?? '').toLowerCase()
  if (/\bci\b|check|build|workflow|run\b/.test(text)) {
    return 'ci'
  }
  if (/deploy|release/.test(text)) {
    return 'deploy'
  }
  if (/review|reply|comment|teammate|owner|answer/.test(text)) {
    return 'reply'
  }
  return 'unknown'
}

/**
 * One row per deadline. `detect` gets the whole scanned record and returns findings; `minutes` is the
 * clock it reads, so the table is also the list of numbers this script owns. Why findings rather than
 * booleans: one row can fire for several items, and the mail is per finding.
 */
export const SCAN_ROWS = [
  {
    id: 'worker-stalled',
    subject: 'a worker has gone silent',
    minutes: (thresholds) => thresholds.workerSilenceMinutes,
    detect: ({ items, workers, thresholds }) =>
      items.flatMap((item) => {
        const worker = workers.get(item.number)
        if (!worker || worker.ask || worker.silentMinutes <= thresholds.workerSilenceMinutes) {
          return []
        }
        // A parked worker is healthy, not stalled (worker-show's own note), and so is one never read.
        if (worker.liveness === 'waiting' || worker.livenessChecked !== true) {
          return []
        }
        return [
          {
            row: 'worker-stalled',
            item: item.number,
            detail: `worker silent ${String(worker.silentMinutes)} min (deadline ${String(thresholds.workerSilenceMinutes)}); liveness ${worker.liveness}, stop ${worker.stopped ? 'confirmed' : 'not confirmed'}`,
            // §4 re-dispatches once; stop 6 is what is left when there is nothing to re-dispatch.
            stop: worker.redispatches >= 1 || worker.liveness === 'dead' ? 6 : null
          }
        ]
      })
  },
  {
    id: 'waiting-past-ci-deadline',
    subject: 'a wait on CI has outlived its deadline',
    minutes: (thresholds) => thresholds.ciWaitMinutes,
    detect: ({ items, now, thresholds }) =>
      items.flatMap((item) => {
        if (item.status !== 'waiting' || wakerKind(item.wait) !== 'ci') {
          return []
        }
        const waited = waitedMinutes(item.wait?.at, now)
        return waited > thresholds.ciWaitMinutes
          ? [
              {
                row: 'waiting-past-ci-deadline',
                item: item.number,
                detail: `waiting ${String(waited)} min on "${item.wait?.text ?? ''}" (deadline ${String(thresholds.ciWaitMinutes)})`,
                stop: null
              }
            ]
          : []
      })
  },
  {
    id: 'waiting-waker-gone',
    subject: 'a wait names a waker that is not armed',
    minutes: () => null,
    detect: ({ items }) =>
      items.flatMap((item) => {
        if (item.status !== 'waiting') {
          return []
        }
        const waits = (item.links ?? []).filter((link) => link?.kind === 'automation')
        // §8: a waiting item names what wakes it; a waker that was disarmed is a wait nobody will wake.
        return waits.length > 0 && waits.every((link) => link.active === false)
          ? [
              {
                row: 'waiting-waker-gone',
                item: item.number,
                detail: `waiting on "${item.wait?.text ?? ''}" with every armed watcher disarmed`,
                stop: null
              }
            ]
          : []
      })
  },
  {
    id: 'waiting-no-waker',
    subject: 'a waiting item names no waker at all',
    minutes: () => null,
    detect: ({ items }) =>
      items.flatMap((item) => {
        if (item.status !== 'waiting') {
          return []
        }
        const named = wakerKind(item.wait) !== 'unknown'
        const armed = (item.links ?? []).some(
          (link) => link?.kind === 'automation' && link.active !== false
        )
        // §8 gives exactly three ways to be woken; waiting with none of them is stuck, not patient.
        return !named && !armed && String(item.wait?.text ?? '').trim() === ''
          ? [
              {
                row: 'waiting-no-waker',
                item: item.number,
                detail: 'waiting with no note and no watcher',
                stop: null
              }
            ]
          : []
      })
  },
  {
    id: 'stale-precheck-heartbeat',
    subject: 'a precheck has stopped stamping',
    minutes: (thresholds) => thresholds.stalePrecheckMinutes,
    detect: ({ stamps, now, expect, thresholds }) =>
      expect.flatMap((name) => {
        const stamp = stamps.get(name)
        if (!stamp) {
          // Never stamped is the silent `skipped_precheck` this heartbeat exists to expose (§3 fact 5).
          return [
            {
              row: 'stale-precheck-heartbeat',
              item: null,
              detail: `precheck "${name}" has never stamped; a precheck that does not run is silent`,
              stop: null
            }
          ]
        }
        const age = Math.round((now - Number(stamp.at)) / 60_000)
        return age > thresholds.stalePrecheckMinutes
          ? [
              {
                row: 'stale-precheck-heartbeat',
                item: null,
                detail: `precheck "${name}" last stamped ${String(age)} min ago (deadline ${String(thresholds.stalePrecheckMinutes)}), exit ${String(stamp.exitCode ?? 'unknown')}`,
                stop: null
              }
            ]
          : []
      })
  },
  {
    id: 'bot-paused',
    subject: 'the bot is paused',
    minutes: () => null,
    detect: ({ bot }) =>
      bot?.paused === true
        ? [
            {
              row: 'bot-paused',
              item: null,
              detail: `"${bot.name}" is paused: its runs are skipped and its mail is held until it resumes (§3 fact 6)`,
              stop: null
            }
          ]
        : []
  },
  {
    id: 'bot-idle',
    subject: 'the bot has stopped touching its own work',
    minutes: (thresholds) => thresholds.idleBotMinutes,
    detect: ({ bot, items, workers, now, thresholds }) => {
      if (!bot || bot.paused === true) {
        return []
      }
      const open = items.filter((item) => item.status === 'working' || item.status === 'planned')
      if (open.length === 0) {
        return []
      }
      const live = open.some((item) => {
        const worker = workers.get(item.number)
        return worker && worker.liveness !== 'dead' && worker.liveness !== 'waiting'
      })
      if (live) {
        return []
      }
      const newest = Math.max(...open.map((item) => Number(item.lastActivityAt ?? 0)))
      const idle = Math.round((now - newest) / 60_000)
      return idle > thresholds.idleBotMinutes
        ? [
            {
              row: 'bot-idle',
              item: null,
              detail: `"${bot.name}" has ${String(open.length)} item(s) claiming work and has touched none of them for ${String(idle)} min (deadline ${String(thresholds.idleBotMinutes)})`,
              stop: null
            }
          ]
        : []
    }
  },
  {
    id: 'needs-you-resurface',
    subject: 'an owner question has gone stale',
    minutes: (thresholds) => thresholds.needsYouResurfaceDays * 24 * 60,
    detect: ({ items, now, thresholds }) => {
      const limit = thresholds.needsYouResurfaceDays * 24 * 60
      return items.flatMap((item) => {
        if (item.status !== 'needs_you') {
          return []
        }
        const waited = waitedMinutes(item.lastActivityAt, now)
        // An unanswered stop blocks everything (§7: nothing merges while unanswered) — so it is surfaced.
        return waited > limit
          ? [
              {
                row: 'needs-you-resurface',
                item: item.number,
                detail: `needs-you for ${String(Math.round(waited / 60 / 24))} day(s) (interval ${String(thresholds.needsYouResurfaceDays)})`,
                stop: null
              }
            ]
          : []
      })
    }
  }
]

function waitedMinutes(at, now) {
  const since = Number(at ?? 0)
  return since > 0 ? Math.max(0, Math.round((now - since) / 60_000)) : 0
}

// ---------------------------------------------------------------- the scanner

/** One scanner: every row, one record, findings in table order. Pure — the reads happen before it. */
export function scan({
  items = [],
  workers = new Map(),
  stamps = new Map(),
  bot = null,
  expect = EXPECTED_PRECHECKS,
  now = Date.now(),
  thresholds = DEFAULTS
}) {
  const record = { items, workers, stamps, bot, expect, now, thresholds }
  return SCAN_ROWS.flatMap((row) => row.detect(record))
}

/** Findings as mail: one status per finding, with stop causes raised through §7's own table. */
export function findingMail({ finding, item = null, orca = DEFAULT_ORCA }) {
  if (finding.stop !== null) {
    const stop = stopMail({
      id: finding.stop,
      number: item?.number ?? finding.item,
      expectedVersion: item?.version ?? null,
      context: fit(`deadline-scan: ${finding.subject}; ${finding.detail}`, 200),
      evidence: [finding.detail],
      orca
    })
    return { subject: stop.subject, body: stop.body, record: stop.record }
  }
  const body = [
    `deadline-scan: ${finding.subject}.`,
    '',
    `- ${finding.detail}`,
    ...(finding.item === null ? [] : [`- item #${String(finding.item)}`]),
    '',
    'Nothing here acts and there is no item change to record: a paused or idle bot cannot be a detector',
    '(§3 fact 7), so this is a finding for you to act on.'
  ].join('\n')
  return { subject: `deadline-scan: ${finding.subject}`, body: `${body}\n`, record: null }
}

function fit(text, max) {
  const value = String(text ?? '')
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`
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

function readBoard(orca, bot) {
  const listed = orcaJson(orca, [
    'bot',
    'item',
    'list',
    '--bot',
    bot,
    '--all',
    '--limit',
    '100',
    '--json'
  ])
  return Array.isArray(listed?.items) ? listed.items : []
}

function readBot(orca, bot) {
  const listed = orcaJson(orca, ['bot', 'list', '--json'])
  const bots = Array.isArray(listed?.bots) ? listed.bots : []
  return bots.find((entry) => entry?.name === bot || entry?.id === bot) ?? null
}

/** Every linked run's live state, so one stall row can read all of them without a second read per item. */
function readWorkers(orca, items) {
  const workers = new Map()
  for (const item of items) {
    const dispatch = (item.links ?? []).find(
      (link) => link?.kind === 'dispatch' && (link.state === 'working' || link.state === 'unknown')
    )
    if (!dispatch) {
      continue
    }
    try {
      const shown = orcaJson(orca, [
        'orchestration',
        'worker-show',
        '--dispatch',
        dispatch.ref,
        '--json'
      ])
      const lastObservedAt =
        shown?.projection?.evidence?.lastObservedAt ?? dispatch.startedAt ?? null
      workers.set(item.number, {
        liveness: shown?.observation?.agentWait
          ? 'waiting'
          : (shown?.projection?.liveness?.verdict ?? 'unknown'),
        livenessChecked: true,
        silentMinutes: waitedMinutes(lastObservedAt, Date.now()),
        stopped: shown?.worker?.state === 'stopped',
        redispatches: (item.links ?? []).filter((link) => link?.kind === 'dispatch').length - 1,
        ask: null
      })
    } catch {
      workers.set(item.number, {
        liveness: 'unknown',
        livenessChecked: false,
        silentMinutes: 0,
        stopped: false,
        redispatches: 0,
        ask: null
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
  if (!stampDir) {
    throw new Error('no git dir to keep stamps under; pass --stamp-dir')
  }
  if (options.stamp) {
    const stamp = writeStamp(stampDir, options.stamp)
    process.stdout.write(`stamped ${stamp.name} at ${new Date(stamp.at).toISOString()}\n`)
    return 0
  }
  if (!loopDir) {
    throw new Error('no git dir to read markers from; pass --loop-dir')
  }

  const findings = []
  const failures = []
  let items = []
  try {
    items = readBoard(options.orca, options.bot)
  } catch (error) {
    // §3 fact 5's rule for a botless command: the error is the finding, and the exit stays 0.
    failures.push(
      `could not read the board: ${error instanceof Error ? error.message : String(error)}`
    )
  }
  let bot = null
  try {
    bot = readBot(options.orca, options.bot)
  } catch (error) {
    failures.push(
      `could not read bot liveness: ${error instanceof Error ? error.message : String(error)}`
    )
  }
  findings.push(
    ...scan({
      items,
      bot,
      workers: readWorkers(options.orca, items),
      stamps: readStamps(stampDir),
      expect: options.expect,
      thresholds: options.thresholds
    })
  )

  if (options.json) {
    process.stdout.write(
      `${JSON.stringify({ findings, failures, hold: readHold(join(loopDir, 'hold.json')) }, null, 2)}\n`
    )
  } else {
    if (readHold(join(loopDir, 'hold.json'))) {
      console.log('global hold is set; findings still leave, transitions do not (§4)')
    }
    for (const failure of failures) {
      console.log(`⚠ ${failure}`)
    }
    for (const finding of findings) {
      console.log(
        `${finding.row}${finding.item === null ? '' : ` #${String(finding.item)}`}: ${finding.detail}`
      )
    }
    if (findings.length === 0 && failures.length === 0) {
      console.log('nothing is overdue')
    }
  }

  if (!options.send) {
    return 0
  }
  const byNumber = new Map(items.map((item) => [item.number, item]))
  for (const finding of findings) {
    const mail = findingMail({
      finding,
      item: finding.item === null ? null : byNumber.get(finding.item),
      orca: options.orca
    })
    const sent = statusMail({
      to: byNumber.get(finding.item)?.owner?.name ?? options.bot,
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
      console.log(`⚠ could not mail ${mail.subject}: ${result.stderr ?? result.status}`)
    }
  }
  return 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    process.exitCode = main()
  } catch (error) {
    console.error(`deadline-scan: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 2
  }
}

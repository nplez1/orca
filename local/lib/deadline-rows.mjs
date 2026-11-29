// §10's deadlines as one predicate table, with the scanner that walks it and the mail each finding sends.
//
// Split from `local/deadline-scan.mjs` for the reason every deadline table is worth isolating: the numbers
// and their predicates are what a reader audits, and the argv that reads a board is not. Nothing here reads
// a file or shells out — `scan` is a pure function of the record its caller assembles.

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DEFAULT_ORCA } from './bot-status-mail.mjs'
import { WORKER_SILENCE_MINUTES } from './loop-state-table.mjs'
import { readJson } from './marker-files.mjs'
import { stopMail } from './stop-causes.mjs'

/**
 * §10's numbers where it has one, and the two it does not, said out loud. `stalePrecheckMinutes` is the
 * script's own because §10 names no precheck cadence; `idleBotMinutes` is the same, because §10 names a
 * `needs-you` resurface interval but no clock for a bot that has stopped touching its work.
 */
export const DEFAULTS = {
  workerSilenceMinutes: WORKER_SILENCE_MINUTES,
  ciWaitMinutes: 90,
  needsYouResurfaceDays: 3,
  stalePrecheckMinutes: 45,
  idleBotMinutes: 120,
  /** How long a finding stays quiet after it was mailed, so a 2-minute ticker is not a mail flood. */
  repeatMinutes: 180,
  alertBot: 'Hermes',
  orca: DEFAULT_ORCA,
  bot: 'workflow-monitor'
}

/** The prechecks whose heartbeats are watched. A precheck not in this list is not expected, not stale. */
export const EXPECTED_PRECHECKS = ['gh-precheck']

// ---------------------------------------------------------------- the predicate table

/** `CI on #47193; a wait wakes me` — the waker an item names, as §8's examples carry them. */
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
 * One row per deadline. `detect` gets the whole scanned record and returns findings; `minutes` is the clock
 * it reads, so this table is also the list of numbers the script owns. `repeatMinutes` overrides the quiet
 * period for a row whose own interval is longer than a tick.
 */
export const SCAN_ROWS = [
  {
    id: 'worker-stalled',
    subject: 'a worker has gone silent',
    minutes: (thresholds) => thresholds.workerSilenceMinutes,
    detect: ({ items, workers, thresholds }) =>
      items.flatMap((item) => {
        const worker = workers.get(item.number)
        // A worker that finished (link settled `completed`, or it left a report) is silent because it is over,
        // so silence is not a stall — the same exclusion `any-worker-stalled` carries in the state table.
        if (!worker || worker.ask || worker.finished === true || worker.livenessChecked !== true) {
          return []
        }
        // A parked worker is healthy, not stalled (worker-show's own note); a dead one is stop 6.
        if (worker.liveness === 'waiting') {
          return []
        }
        if (worker.dead) {
          return [
            {
              row: 'worker-stalled',
              subject: 'a worker is dead',
              item: item.number,
              // Why the kind is in the key: a silence mail must not suppress the dead-worker mail.
              key: `dead:${String(worker.seek ?? '')}`,
              detail: `worker ${String(worker.seek ?? '')} is over: liveness ${worker.liveness}, ${String(worker.silentMinutes)} min since its last record`,
              stop: 6
            }
          ]
        }
        return worker.silentMinutes > thresholds.workerSilenceMinutes
          ? [
              {
                row: 'worker-stalled',
                subject: 'a worker has gone silent',
                item: item.number,
                key: `silent:${String(worker.seek ?? '')}`,
                detail: `worker ${String(worker.seek ?? '')} silent ${String(worker.silentMinutes)} min (deadline ${String(thresholds.workerSilenceMinutes)}); liveness ${worker.liveness}`,
                // §4 re-dispatches once; the retry count is the loop's, so this only names the stop.
                stop: null
              }
            ]
          : []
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
                subject: 'a wait on CI has outlived its deadline',
                item: item.number,
                key: String(item.wait?.text ?? ''),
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
                subject: 'a wait names a waker that is not armed',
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
                subject: 'a waiting item names no waker at all',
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
              subject: 'a precheck has stopped stamping',
              item: null,
              key: name,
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
                subject: 'a precheck has stopped stamping',
                item: null,
                key: name,
                detail: `precheck "${name}" last stamped ${String(age)} min ago (deadline ${String(thresholds.stalePrecheckMinutes)}), exit ${String(stamp.exitCode ?? 'unknown')}`,
                stop: null
              }
            ]
          : []
      })
  },
  {
    id: 'bot-missing',
    subject: 'the bot this scans for is not on the roster',
    minutes: () => null,
    detect: ({ bot, botUnknown, expectBot }) =>
      bot === null && botUnknown !== true
        ? [
            {
              row: 'bot-missing',
              subject: 'the bot this scans for is not on the roster',
              item: null,
              detail: `no bot named "${expectBot}" is reachable, so nothing it owns is being watched`,
              stop: null
            }
          ]
        : []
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
              subject: 'the bot is paused',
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
        return worker && !worker.dead && worker.liveness !== 'waiting'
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
              subject: 'the bot has stopped touching its own work',
              item: null,
              key: String(bot.name ?? ''),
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
    repeatMinutes: (thresholds) => thresholds.needsYouResurfaceDays * 24 * 60,
    detect: ({ items, now, thresholds }) => {
      const limit = thresholds.needsYouResurfaceDays * 24 * 60
      return items.flatMap((item) => {
        if (item.status !== 'needs_you') {
          return []
        }
        const waited = waitedMinutes(item.lastActivityAt, now)
        // An unanswered stop blocks everything (§7: nothing merges while unanswered), so it is surfaced.
        return waited > limit
          ? [
              {
                row: 'needs-you-resurface',
                subject: 'an owner question has gone stale',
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
  botUnknown = false,
  expectBot = DEFAULTS.bot,
  expect = EXPECTED_PRECHECKS,
  now = Date.now(),
  thresholds = DEFAULTS
}) {
  const record = { items, workers, stamps, bot, botUnknown, expectBot, expect, now, thresholds }
  return SCAN_ROWS.flatMap((row) => row.detect(record))
}

/**
 * Findings as mail. A finding about a bot goes to `alertBot` — a paused bot's own mail is held, so mailing
 * it its own alarm is the one delivery guaranteed not to arrive — and a stop-worthy one is raised through
 * §7's own table so its option set is not a second one.
 */
export function findingMail({
  finding,
  item = null,
  bot,
  alertBot = DEFAULTS.alertBot,
  orca = DEFAULT_ORCA,
  held = false
}) {
  const aboutABot = finding.item === null
  const to = aboutABot ? alertBot : bot
  if (finding.stop !== null && item && !held) {
    const stop = stopMail({
      id: finding.stop,
      number: item.number,
      expectedVersion: item.version ?? null,
      context: fit(`deadline-scan: ${finding.detail}`, 200),
      evidence: [finding.detail],
      orca
    })
    return {
      to,
      subject: stop.subject,
      body: stop.body,
      record: stop.record,
      shelf: stop.shelfRecord
    }
  }
  // Under the global hold nothing transitions (§4), so the finding is reported without a write.
  const lines = [
    `deadline-scan: ${finding.subject}.`,
    '',
    `- ${finding.detail}`,
    ...(finding.item === null ? [] : [`- item #${String(finding.item)}`]),
    '',
    held
      ? 'The global hold is set, so this is a report and not a transition (§4).'
      : 'Nothing here acts: a paused or idle bot cannot be a detector (§3 fact 7).'
  ]
  return {
    to,
    subject: `deadline-scan: ${finding.subject}`,
    body: `${lines.join('\n')}\n`,
    record: null,
    shelf: null
  }
}

function fit(text, max) {
  const value = String(text ?? '')
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`
}

/** Which findings were mailed, and when — the brake on a 2-minute ticker (§10's cadence). */
export function readSent(dir) {
  return readJson(join(dir, 'deadline-sent.json')) ?? {}
}

/** A finding's identity: the row, the item, and the row's own stable key — never the detail's minute count. */
export function sentKey(finding) {
  return `${finding.row}:${String(finding.item ?? '-')}:${String(finding.key ?? finding.detail ?? '')}`
}

/**
 * Why a key and not a queue: one already mailed inside its quiet period is the same news. `repeatMinutes`
 * comes from the row when it has its own interval.
 */
export function dueFindings({ findings, sent, now, thresholds = DEFAULTS }) {
  return findings.filter((finding) => {
    const row = SCAN_ROWS.find((entry) => entry.id === finding.row)
    const quiet = row?.repeatMinutes ? row.repeatMinutes(thresholds) : thresholds.repeatMinutes
    const last = Number(sent[sentKey(finding)] ?? 0)
    return !(last > 0 && now - last < quiet * 60_000)
  })
}

export function recordSent({ dir, findings, now = Date.now() }) {
  if (findings.length === 0) {
    return
  }
  const sent = readSent(dir)
  for (const finding of findings) {
    sent[sentKey(finding)] = now
  }
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'deadline-sent.json'), `${JSON.stringify(sent, null, 2)}\n`)
}

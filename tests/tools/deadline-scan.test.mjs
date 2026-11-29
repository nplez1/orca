import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { readHold } from '../../local/lib/bot-state.mjs'
import {
  DEFAULTS,
  EXPECTED_PRECHECKS,
  dueFindings,
  SCAN_ROWS,
  scan,
  sentKey
} from '../../local/lib/deadline-rows.mjs'
import {
  findingMail,
  parseArgs,
  readSent,
  readStamps,
  recordSent,
  stampPath,
  wakerKind,
  writeStamp
} from '../../local/deadline-scan.mjs'

// bot-system-spec.md §10's numbers and §3 fact 5's heartbeats: one scanner, one predicate table.
const NOW = Date.parse('2026-11-28T12:00:00Z')
const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE
const dirs = []

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'orca-deadline-scan-'))
  dirs.push(dir)
  return dir
}

/**
 * A stand-in for `orca-np`. Why a real subprocess: `--full` and the mail argv are what the scanner builds, and
 * the stub answers `lastObservedAt` only when `--full` is passed — a stub that always answered it would pass
 * the very regression the `--full` test exists for.
 */
function stubScan(dir, { boardOk = true } = {}) {
  writeFileSync(
    join(dir, 'board.json'),
    JSON.stringify({
      ok: true,
      result: {
        botName: 'workflow-monitor',
        items: [
          {
            number: 1,
            status: 'in_progress',
            lastActivityAt: NOW - 30 * MINUTE,
            links: [{ kind: 'dispatch', ref: 'dispatch:abc', state: 'working' }]
          }
        ]
      }
    })
  )
  writeFileSync(
    join(dir, 'worker.json'),
    JSON.stringify({
      ok: true,
      result: {
        dispatch: { id: 'dispatch:abc', status: 'running' },
        worker: { state: 'working' },
        projection: {
          liveness: { verdict: 'live' },
          evidence: { lastObservedAt: NOW - 40 * MINUTE }
        }
      }
    })
  )
  const cli = join(dir, 'orca-scan.sh')
  writeFileSync(
    cli,
    `#!/bin/bash
printf '%s\\n' "$*" >> '${dir}/calls.log'
case "$2" in
  item) ${boardOk ? `cat '${dir}/board.json'` : `echo '{"ok":false,"error":{"code":"unavailable","message":"the board is not answering"}}'; exit 1`} ;;
  list) echo '{"ok":true,"result":{"bots":[{"name":"workflow-monitor","paused":false,"lastActivityAt":${String(NOW - 30 * MINUTE)}}]}}' ;;
  worker-show) case "$*" in *--full*) cat '${dir}/worker.json' ;; *) echo '{"ok":true,"result":{"worker":{"state":"working"}}}' ;; esac ;;
  send) { printf '%s\\n' "$*"; cat; printf -- '---\\n'; } >> '${dir}/send.log'; echo '{"ok":true,"result":{}}' ;;
  *) echo '{"ok":false,"error":{"code":"unexpected","message":"unexpected call"}}'; exit 1 ;;
esac
`
  )
  chmodSync(cli, 0o755)
  return cli
}

// ------------------------------------------------------------------ deadline-scan (§10, §3 fact 5)

function board(overrides = {}) {
  return { now: NOW, thresholds: { ...DEFAULTS }, expect: [], ...overrides }
}

const item = (overrides = {}) => ({
  number: 1,
  status: 'working',
  lastActivityAt: NOW - MINUTE,
  links: [],
  wait: null,
  ...overrides
})

const stalled = (overrides = {}) => ({
  liveness: 'live',
  dead: false,
  silentMinutes: 21,
  livenessChecked: true,
  seek: 'dispatch:a',
  ...overrides
})

/** Row id → the record that must fire it, and the one just under its clock that must not. */
const CASES = {
  'worker-stalled': {
    fire: () => board({ items: [item()], workers: new Map([[1, stalled()]]) }),
    quiet: () => board({ items: [item()], workers: new Map([[1, stalled({ silentMinutes: 19 })]]) })
  },
  'waiting-past-ci-deadline': {
    fire: () =>
      board({
        items: [
          item({
            status: 'waiting',
            wait: { text: 'CI on #47193; a wait wakes me', at: NOW - 91 * MINUTE }
          })
        ]
      }),
    quiet: () =>
      board({
        items: [
          item({
            status: 'waiting',
            wait: { text: 'CI on #47193; a wait wakes me', at: NOW - 89 * MINUTE }
          })
        ]
      })
  },
  'waiting-waker-gone': {
    fire: () =>
      board({
        items: [
          item({
            status: 'waiting',
            wait: { text: 'the deploy', at: NOW - MINUTE },
            links: [{ kind: 'automation', ref: 'automation:1', active: false }]
          })
        ]
      }),
    quiet: () =>
      board({
        items: [
          item({
            status: 'waiting',
            wait: { text: 'the deploy', at: NOW - MINUTE },
            links: [{ kind: 'automation', ref: 'automation:1', active: true }]
          })
        ]
      })
  },
  'waiting-no-waker': {
    fire: () =>
      board({ items: [item({ status: 'waiting', wait: { text: '', at: NOW - MINUTE } })] }),
    quiet: () =>
      board({ items: [item({ status: 'waiting', wait: { text: 'a teammate review', at: NOW } })] })
  },
  'stale-precheck-heartbeat': {
    fire: () =>
      board({
        stamps: new Map([['gh-precheck', { name: 'gh-precheck', at: NOW - 46 * MINUTE }]]),
        expect: ['gh-precheck']
      }),
    quiet: () =>
      board({
        stamps: new Map([['gh-precheck', { name: 'gh-precheck', at: NOW - 44 * MINUTE }]]),
        expect: ['gh-precheck']
      })
  },
  'bot-missing': {
    fire: () => board({ bot: null, expectBot: 'workflow-monitor', items: [] }),
    quiet: () => board({ bot: { name: 'workflow-monitor', paused: false }, items: [] })
  },
  'bot-paused': {
    fire: () => board({ bot: { name: 'workflow-monitor', paused: true }, items: [item()] }),
    quiet: () => board({ bot: { name: 'workflow-monitor', paused: false }, items: [item()] })
  },
  'bot-idle': {
    fire: () =>
      board({
        bot: { name: 'workflow-monitor', paused: false },
        items: [item({ lastActivityAt: NOW - 121 * MINUTE })],
        workers: new Map()
      }),
    quiet: () =>
      board({
        bot: { name: 'workflow-monitor', paused: false },
        items: [item({ lastActivityAt: NOW - 119 * MINUTE })],
        workers: new Map()
      })
  },
  'needs-you-resurface': {
    fire: () => board({ items: [item({ status: 'needs_you', lastActivityAt: NOW - 4 * DAY })] }),
    quiet: () => board({ items: [item({ status: 'needs_you', lastActivityAt: NOW - 2 * DAY })] })
  }
}

it('has one row per deadline, each with its own clock and its own subject', () => {
  expect(SCAN_ROWS.map((row) => row.id).sort()).toEqual(Object.keys(CASES).sort())
  expect(SCAN_ROWS).toHaveLength(9)
  for (const row of SCAN_ROWS) {
    expect(row.subject, row.id).toBeTruthy()
    expect(typeof row.detect, row.id).toBe('function')
    expect(typeof row.minutes, row.id).toBe('function')
    if (row.minutes(DEFAULTS) !== null) {
      expect(row.minutes(DEFAULTS), row.id).toBeGreaterThan(0)
    }
  }
})

for (const row of SCAN_ROWS) {
  it(`fires \`${row.id}\` on its deadline and stays quiet just under it`, () => {
    const fired = scan(CASES[row.id].fire())
    const finding = fired.find((entry) => entry.row === row.id)
    expect(finding, row.id).toBeTruthy()
    expect(finding.detail).toBeTruthy()
    // §7's mail is built from the row's subject, so a finding without one mails "undefined".
    expect(finding.subject).toBe(row.subject)
    expect(scan(CASES[row.id].quiet()).map((entry) => entry.row)).not.toContain(row.id)
  })
}

it('reports a precheck that has never stamped, which is what a silent skip looks like', () => {
  const findings = scan(board({ expect: EXPECTED_PRECHECKS }))
  expect(findings.map((finding) => finding.detail).join(' ')).toContain('has never stamped')
})

it('ignores a precheck nobody declared expected', () => {
  expect(
    scan(board({ bot: { name: 'workflow-monitor', paused: false }, stamps: new Map(), expect: [] }))
  ).toEqual([])
})

it('scans one record once, in table order, with no read of its own', () => {
  const findings = scan(
    board({
      bot: { name: 'workflow-monitor', paused: true },
      items: [
        item({ number: 4, status: 'needs_you', lastActivityAt: NOW - 5 * DAY }),
        item({ number: 5, lastActivityAt: NOW - 130 * MINUTE })
      ],
      workers: new Map()
    })
  )
  const order = findings.map((finding) => finding.row)
  expect(order).toEqual([...order].sort((a, b) => rowIndex(a) - rowIndex(b)))
  expect(order).toContain('bot-paused')
  expect(order).toContain('needs-you-resurface')
})

function rowIndex(id) {
  return SCAN_ROWS.findIndex((row) => row.id === id)
}

it("names the waker an item waits on, in §8's four kinds", () => {
  expect(wakerKind({ text: 'CI on #47193; a wait wakes me' })).toBe('ci')
  expect(wakerKind({ text: 'the workflow run' })).toBe('ci')
  expect(wakerKind({ text: 'the release deploy' })).toBe('deploy')
  expect(wakerKind({ text: "a teammate's review" })).toBe('reply')
  expect(wakerKind({ text: 'someday' })).toBe('unknown')
  expect(wakerKind(null)).toBe('unknown')
})

it('raises stop 6 for a worker that is over, and nothing for one that is merely quiet', () => {
  const dead = scan(
    board({
      items: [item()],
      workers: new Map([[1, stalled({ dead: true, liveness: 'exited', silentMinutes: 30 })]])
    })
  )
  const finding = dead.find((entry) => entry.row === 'worker-stalled')
  expect(finding.stop).toBe(6)
  const mail = findingMail({ finding, item: { number: 1, version: 3 }, bot: 'workflow-monitor' })
  expect(mail.subject).toBe('Stop 6: worker died')
  expect(mail.body).toContain('bot item set 1 --expected-version 3')

  const quiet = scan(
    board({ items: [item()], workers: new Map([[1, stalled({ silentMinutes: 30 })]]) })
  )
  const silent = quiet.find((entry) => entry.row === 'worker-stalled')
  expect(silent.stop).toBeNull()
  // The same worker, so the key is what separates the two: a silence mail must not mute stop 6.
  expect(sentKey(silent)).not.toBe(sentKey(finding))
})

it('never calls a finished worker stalled, because silence after it finished is not a stall', () => {
  const quietBot = { name: 'workflow-monitor', paused: false }
  expect(
    scan(
      board({
        bot: quietBot,
        items: [item()],
        workers: new Map([[1, stalled({ finished: true, silentMinutes: 300 })]])
      })
    )
  ).toEqual([])
  // The same worker without the flag is the stall the row exists for: `finished` is the only difference.
  expect(
    scan(board({ bot: quietBot, items: [item()], workers: new Map([[1, stalled()]]) })).map(
      (entry) => entry.row
    )
  ).toContain('worker-stalled')
})

it('asks worker-show for --full, without which a silent worker has no timestamp to be silent by', () => {
  const dir = tempDir()
  const loop = join(dir, 'loop')
  const cli = stubScan(dir, { boardOk: true })
  const out = execFileSync(
    process.execPath,
    [
      'local/deadline-scan.mjs',
      '--orca',
      cli,
      '--loop-dir',
      loop,
      '--expect',
      'gh-precheck',
      '--json'
    ],
    {
      cwd: new URL('../..', import.meta.url).pathname,
      encoding: 'utf8',
      env: { ...process.env, ORCA_BOT_STATE_ROOT: join(dir, 'bot-system') }
    }
  )
  expect(readFileSync(join(dir, 'calls.log'), 'utf8')).toContain(
    'worker-show --dispatch dispatch:abc --full'
  )
  // The finding is the point: the stub answers `lastObservedAt` only when --full is passed, as the CLI does.
  expect(JSON.parse(out).findings.map((entry) => entry.row)).toContain('worker-stalled')
})

it('mails a scan failure through the same quiet period, so one broken read is one mail', () => {
  const dir = tempDir()
  const loop = join(dir, 'loop')
  const cli = stubScan(dir, { boardOk: false })
  const tick = () =>
    execFileSync(
      process.execPath,
      ['local/deadline-scan.mjs', '--orca', cli, '--loop-dir', loop, '--send'],
      {
        cwd: new URL('../..', import.meta.url).pathname,
        encoding: 'utf8',
        env: { ...process.env, ORCA_BOT_STATE_ROOT: join(dir, 'bot-system') }
      }
    )
  tick()
  tick()
  const sends = readFileSync(join(dir, 'send.log'), 'utf8')
  expect(sends).toContain('deadline-scan: the scan could not finish')
  expect(sends.match(/deadline-scan: the scan could not finish/g)).toHaveLength(1)
})

it('never calls a parked or unread worker stalled: waiting is healthy, and unread is not evidence', () => {
  const quietBot = { name: 'workflow-monitor', paused: false }
  expect(
    scan(
      board({
        bot: quietBot,
        items: [item()],
        workers: new Map([[1, stalled({ liveness: 'waiting', silentMinutes: 300 })]])
      })
    )
  ).toEqual([])
  expect(
    scan(
      board({
        bot: quietBot,
        items: [item()],
        workers: new Map([[1, stalled({ livenessChecked: false, silentMinutes: 300 })]])
      })
    )
  ).toEqual([])
})

it('mails a finding about a bot to the alert bot, because a paused bot hears nothing (§3 fact 6)', () => {
  const finding = {
    row: 'bot-paused',
    subject: 'the bot is paused',
    item: null,
    detail: '"workflow-monitor" is paused',
    stop: null
  }
  const mail = findingMail({ finding, bot: 'workflow-monitor', alertBot: 'Hermes' })
  expect(mail.to).toBe('Hermes')
  expect(mail.subject).toContain('deadline-scan:')
  expect(mail.record).toBeNull()
  expect(mail.body).toContain(
    'no item change to record'.replace('no item change to record', 'Nothing here acts')
  )
})

it('reports a finding under the global hold without asking for a transition (§4)', () => {
  const finding = {
    row: 'worker-stalled',
    subject: 'a worker is dead',
    item: 1,
    detail: 'gone',
    stop: 6
  }
  const mail = findingMail({
    finding,
    item: { number: 1, version: 2 },
    bot: 'workflow-monitor',
    held: true
  })
  expect(mail.record).toBeNull()
  expect(mail.body).toContain('global hold')
})

it('stays quiet about the same finding inside its repeat window', () => {
  const finding = { row: 'bot-paused', item: null, detail: 'the bot is paused' }
  const sent = { [sentKey(finding)]: NOW - 10 * MINUTE }
  expect(dueFindings({ findings: [finding], sent, now: NOW, thresholds: DEFAULTS })).toEqual([])
  expect(
    dueFindings({ findings: [finding], sent: {}, now: NOW, thresholds: DEFAULTS })
  ).toHaveLength(1)
  // A row with its own longer interval (the 3-day resurface) is not re-mailed every 3 hours.
  const resurface = { row: 'needs-you-resurface', item: 4, detail: 'needs-you for 4 day(s)' }
  expect(
    dueFindings({
      findings: [resurface],
      sent: { [sentKey(resurface)]: NOW - DAY },
      now: NOW,
      thresholds: DEFAULTS
    })
  ).toEqual([])
})

it('round-trips a heartbeat stamp through the file a precheck writes', () => {
  const dir = tempDir()
  const written = writeStamp(dir, 'gh-precheck', { now: NOW, exitCode: 3 })
  expect(written).toEqual({ name: 'gh-precheck', at: NOW, exitCode: 3 })
  expect(JSON.parse(readFileSync(stampPath(dir, 'gh-precheck'), 'utf8')).exitCode).toBe(3)
  expect(readStamps(dir).get('gh-precheck').at).toBe(NOW)
  // A stamp file that is not a stamp is not evidence of a heartbeat.
  rmSync(stampPath(dir, 'gh-precheck'))
  expect(readStamps(dir).size).toBe(0)
})

it('records what was mailed, so the next tick can stay quiet', () => {
  const dir = tempDir()
  mkdirSync(dir, { recursive: true })
  const finding = { row: 'bot-paused', item: null, detail: 'the bot is paused' }
  recordSent({ dir, findings: [finding], now: NOW })
  expect(readSent(dir)[sentKey(finding)]).toBe(NOW)
  // The key names the finding's own subject, so two prechecks do not silence each other.
  const a = {
    row: 'stale-precheck-heartbeat',
    item: null,
    detail: 'precheck "a" has never stamped'
  }
  const b = {
    row: 'stale-precheck-heartbeat',
    item: null,
    detail: 'precheck "b" has never stamped'
  }
  expect(sentKey(a)).not.toBe(sentKey(b))
})

it("reads §10's numbers as the defaults it reports", () => {
  expect(DEFAULTS.workerSilenceMinutes).toBe(20)
  expect(DEFAULTS.ciWaitMinutes).toBe(90)
  expect(DEFAULTS.needsYouResurfaceDays).toBe(3)
  // §10 names no precheck cadence and no idle clock, so both are the script's own and say so.
  expect(DEFAULTS.stalePrecheckMinutes).toBe(45)
  expect(DEFAULTS.idleBotMinutes).toBe(120)
})

it('replaces the expected-precheck list rather than appending to it', () => {
  expect(parseArgs(['--expect', 'nightly-sweep']).expect).toEqual(['nightly-sweep'])
  expect(parseArgs([]).expect).toEqual(EXPECTED_PRECHECKS)
  expect(parseArgs(['--stamp', 'x', '--code', '7'])).toMatchObject({ stamp: 'x', code: 7 })
})

it('reads an ambiguous hold file as held, because the brake is the safe reading', () => {
  const dir = tempDir()
  const path = join(dir, 'hold.json')
  expect(readHold(dir)).toBeNull()
  for (const text of ['{}', 'null', '{"held":"true"}', '{"held":true}', '{"held":']) {
    writeFileSync(path, text)
    // The live reader, not a copy of it: `deadline-scan` and `loop-step` both call this one.
    expect(readHold(dir), text).not.toBeNull()
  }
  expect(readHold(dir)).toMatchObject({ held: true, source: 'unreadable' })
  writeFileSync(path, '{"held":false}')
  expect(readHold(dir)).toBeNull()
})

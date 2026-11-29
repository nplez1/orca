import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import {
  DEFAULTS,
  EXPECTED_PRECHECKS,
  SCAN_ROWS,
  findingMail,
  readStamps,
  scan,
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

function stampDir() {
  const dir = mkdtempSync(join(tmpdir(), 'orca-deadline-scan-'))
  dirs.push(dir)
  return dir
}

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

/** Row id → the record that must fire it, and the one just under its clock that must not. */
const CASES = {
  'worker-stalled': {
    fire: () =>
      board({
        items: [item()],
        workers: new Map([
          [
            1,
            {
              silentMinutes: 21,
              liveness: 'alive',
              livenessChecked: true,
              stopped: true,
              redispatches: 0
            }
          ]
        ])
      }),
    quiet: () =>
      board({
        items: [item()],
        workers: new Map([
          [
            1,
            {
              silentMinutes: 19,
              liveness: 'alive',
              livenessChecked: true,
              stopped: true,
              redispatches: 0
            }
          ]
        ])
      })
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

it('has one row per deadline, each with its own clock', () => {
  expect(SCAN_ROWS.map((row) => row.id).sort()).toEqual(Object.keys(CASES).sort())
  expect(SCAN_ROWS).toHaveLength(8)
  for (const row of SCAN_ROWS) {
    expect(row.subject, row.id).toBeTruthy()
    expect(typeof row.detect, row.id).toBe('function')
    expect(typeof row.minutes, row.id).toBe('function')
  }
})

for (const row of SCAN_ROWS) {
  it(`fires \`${row.id}\` on its deadline and stays quiet just under it`, () => {
    const fired = scan(CASES[row.id].fire())
    expect(fired.map((finding) => finding.row)).toContain(row.id)
    expect(fired.find((finding) => finding.row === row.id).detail).toBeTruthy()
    expect(scan(CASES[row.id].quiet()).map((finding) => finding.row)).not.toContain(row.id)
  })
}

it('reports a precheck that has never stamped, which is what a silent skip looks like', () => {
  const findings = scan(board({ expect: EXPECTED_PRECHECKS }))
  expect(findings.map((finding) => finding.detail).join(' ')).toContain('has never stamped')
})

it('ignores a precheck nobody declared expected', () => {
  expect(scan(board({ stamps: new Map(), expect: [] }))).toEqual([])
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

it('raises stop 6 through §7 for a worker with no re-dispatch left, and only then', () => {
  const fresh = scan(
    board({
      items: [item()],
      workers: new Map([
        [
          1,
          {
            silentMinutes: 30,
            liveness: 'alive',
            livenessChecked: true,
            stopped: true,
            redispatches: 0
          }
        ]
      ])
    })
  )
  expect(fresh.find((finding) => finding.row === 'worker-stalled').stop).toBeNull()

  const spent = scan(
    board({
      items: [item()],
      workers: new Map([
        [
          1,
          {
            silentMinutes: 30,
            liveness: 'dead',
            livenessChecked: true,
            stopped: true,
            redispatches: 1
          }
        ]
      ])
    })
  )
  const finding = spent.find((entry) => entry.row === 'worker-stalled')
  expect(finding.stop).toBe(6)
  const mail = findingMail({ finding, item: item() })
  expect(mail.subject).toBe('Stop 6: worker died')
  expect(mail.record).toContain('bot item set 1')
})

it('never calls a parked worker stalled: § worker-show says waiting is healthy', () => {
  const findings = scan(
    board({
      items: [item()],
      workers: new Map([
        [
          1,
          {
            silentMinutes: 300,
            liveness: 'waiting',
            livenessChecked: true,
            stopped: false,
            redispatches: 0,
            ask: { question: 'ok?' }
          }
        ]
      ])
    })
  )
  expect(findings).toEqual([])
})

it('mails a finding as a status line, and claims no item change it cannot make', () => {
  const finding = {
    row: 'bot-paused',
    item: null,
    detail: '"workflow-monitor" is paused',
    stop: null
  }
  const mail = findingMail({ finding })
  expect(mail.subject).toContain('deadline-scan:')
  expect(mail.body).toContain('"workflow-monitor" is paused')
  expect(mail.record).toBeNull()
  expect(mail.body).toContain('no item change to record')
})

it('round-trips a heartbeat stamp through the file a precheck writes', () => {
  const dir = stampDir()
  const written = writeStamp(dir, 'gh-precheck', { now: NOW })
  expect(written).toEqual({ name: 'gh-precheck', at: NOW, exitCode: 0 })
  expect(JSON.parse(readFileSync(stampPath(dir, 'gh-precheck'), 'utf8')).at).toBe(NOW)
  const stamps = readStamps(dir)
  expect(stamps.get('gh-precheck').at).toBe(NOW)
  // A stamp file that is not a stamp is not evidence of a heartbeat.
  rmSync(stampPath(dir, 'gh-precheck'))
  expect(readStamps(dir).size).toBe(0)
})

it("reads §10's numbers as the defaults it reports", () => {
  expect(DEFAULTS.workerSilenceMinutes).toBe(20)
  expect(DEFAULTS.ciWaitMinutes).toBe(90)
  expect(DEFAULTS.needsYouResurfaceDays).toBe(3)
})

// The four guards a review found silently inverted: a finished worker read as stalled, a spending row
// evaluated among the free ones, a quiet-period key that moved every tick, and a failed roster read read as
// an absent bot.

import { describe, expect, it } from 'vitest'
import { scan, sentKey } from '../../local/lib/deadline-rows.mjs'
import { workerFacts } from '../../local/lib/loop-records.mjs'
import { nextAction } from '../../local/lib/loop-state-table.mjs'

const SILENT = {
  silentMinutes: 30,
  livenessChecked: true,
  liveness: 'live',
  dead: false,
  redispatches: 0,
  seek: 'dispatch-1'
}

const WORKING = { status: 'working', stage: 'fix', issue: 'open', hold: false, caps: {} }

const REVIEW = {
  status: 'working',
  stage: 'review',
  issue: 'open',
  hold: false,
  head: { sha: 'a'.repeat(40) },
  verdict: {
    head: 'a'.repeat(40),
    coversHead: true,
    rounds: 1,
    findings: [{ severity: 'SHOULD-FIX', resolved: false, file: 'local/a.mjs' }]
  },
  caps: {}
}

describe('a silent worker', () => {
  it('is stalled only while it is unfinished', () => {
    expect(nextAction({ ...WORKING, worker: SILENT }).row).toBe('any-worker-stalled')
    expect(nextAction({ ...WORKING, worker: { ...SILENT, finished: true } }).row).toBe(null)
  })

  it('is finished when its link completed or it left a report', () => {
    const now = Date.now()
    const shown = { liveness: 'live', lastObservedAt: now - 3_600_000 }
    expect(workerFacts({ shown, link: { state: 'completed' }, now }).finished).toBe(true)
    expect(workerFacts({ shown, link: { state: 'stopped', report: 'done' }, now }).finished).toBe(
      true
    )
    expect(workerFacts({ shown, link: { state: 'running' }, now }).finished).toBe(false)
  })
})

describe('a review with findings open', () => {
  it('spends a worker turn, so a spent budget stops it rather than dispatching again', () => {
    expect(REVIEW.caps.workerTurns).toBeUndefined()
    expect(nextAction(REVIEW).row).toBe('review-findings-open')
    expect(nextAction({ ...REVIEW, caps: { workerTurns: 8 } }).row).toBe('stop-4')
  })
})

describe('the quiet-period key', () => {
  it('is the row and its stable key, not the detail whose minute count moves every tick', () => {
    const first = { row: 'worker-stalled', item: 7, key: 'dispatch-1', detail: 'silent 21 min' }
    const second = { row: 'worker-stalled', item: 7, key: 'dispatch-1', detail: 'silent 23 min' }
    expect(sentKey(first)).toBe(sentKey(second))
    expect(sentKey(first)).not.toBe(sentKey({ ...second, key: 'dispatch-2' }))
  })
})

describe('the bot-missing row', () => {
  it('stays quiet when the roster could not be read at all', () => {
    const rows = (botUnknown) => scan({ bot: null, botUnknown }).map((finding) => finding.row)
    expect(rows(true)).not.toContain('bot-missing')
    expect(rows(false)).toContain('bot-missing')
  })
})

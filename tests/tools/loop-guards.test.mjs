// The four guards a review found silently inverted: a finished worker read as stalled, a spending row
// evaluated among the free ones, a quiet-period key that moved every tick, and a failed roster read read as
// an absent bot.

import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { scan, sentKey } from '../../local/lib/deadline-rows.mjs'
import { allowlistFingerprint } from '../../local/gate-verdict-cache.mjs'
import { readGateMarkers, workerFacts } from '../../local/lib/loop-records.mjs'
import { nextAction } from '../../local/lib/loop-state-table.mjs'

const dirs = []

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'orca-loop-guards-'))
  dirs.push(dir)
  return dir
}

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

describe('the gate markers', () => {
  it('reads a docs-only head from its gated ancestor, and no marker at all as no verdict', () => {
    const dir = tempDir()
    const git = (args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim()
    git(['init', '--quiet', '--initial-branch=main'])
    git(['config', 'user.email', 'agent@example.com'])
    git(['config', 'user.name', 'agent'])
    writeFileSync(join(dir, 'a.ts'), 'export const a = 1\n')
    git(['add', '.'])
    git(['commit', '--quiet', '-m', 'feat: code'])
    const gated = git(['rev-parse', 'HEAD'])
    mkdirSync(join(dir, 'docs'), { recursive: true })
    writeFileSync(join(dir, 'docs', 'note.md'), '# note\n')
    git(['add', '.'])
    git(['commit', '--quiet', '-m', 'docs: note'])
    const head = git(['rev-parse', 'HEAD'])

    const commonDir = join(dir, '.git')
    const cacheDir = join(commonDir, 'orca-gate')
    const allowlistPath = join(process.cwd(), 'local/unit-known-red.json')
    const short = gated.slice(0, 12)
    mkdirSync(join(commonDir, 'orca-lint'), { recursive: true })
    writeFileSync(
      join(commonDir, 'orca-lint', `${short}.json`),
      JSON.stringify({ revision: gated, allPassed: true, failed: [] })
    )
    mkdirSync(cacheDir, { recursive: true })
    writeFileSync(
      join(cacheDir, `${short}-${allowlistFingerprint(readFileSync(allowlistPath))}.json`),
      JSON.stringify({ revision: gated, clean: true, exitCode: 0 })
    )

    // The markers exist only for the ancestor: returning null before the verdict walks would lose this head.
    expect(readGateMarkers({ commonDir, cacheDir, allowlistPath, head, git })).toMatchObject({
      verdict: 'pass'
    })
    // No marker anywhere is "nobody gated this head", which is null and not a failure.
    expect(
      readGateMarkers({
        commonDir: join(dir, 'no-markers'),
        cacheDir: join(dir, 'no-cache'),
        allowlistPath,
        head,
        git
      })
    ).toBeNull()
  })
})

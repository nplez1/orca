import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { appendEvent, readEventLog, storeHeadReport } from '../../local/lib/loop-records.mjs'
import { setHold } from '../../local/lib/bot-state.mjs'
import { stubRepo, stubTick, tickEnv } from './loop-step-tick-fixture.mjs'

// The tick's own record of an act in flight (`<loop>/intent/<item>.json`): a tick that dies mid-act must be
// resumed, never repeated — a second worker for one head is the defect this file exists to catch.
const TICK = new URL('../../local/loop-step.mjs', import.meta.url).pathname
const dirs = []

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'orca-loop-intent-'))
  dirs.push(dir)
  return dir
}

function runTick(cli, loop, repo) {
  return execFileSync(
    process.execPath,
    [TICK, '--orca', cli, '--act', '--loop-dir', loop, '--bot', 'Hermes'],
    { cwd: repo, encoding: 'utf8', env: tickEnv(loop) }
  )
}

/** The board a stalled-worker tick acts on: one item whose dispatch link has gone quiet. */
function stalledBoard({ linkState = 'working' } = {}) {
  return {
    botName: 'Hermes',
    items: [
      {
        number: 12,
        title: 'feat: a branch',
        description: 'Why: because.',
        status: 'in_progress',
        doneMeans: 'auto',
        version: 5,
        lastActivityAt: Date.now(),
        owner: { botId: 'b1', name: 'Hermes' },
        links: [
          {
            kind: 'dispatch',
            ref: 'dispatch:abc',
            state: linkState,
            startedAt: Date.now() - 30 * 60_000
          }
        ]
      }
    ]
  }
}

it('resumes the act a tick that died after worker-start left in flight, never a second worker', () => {
  const dir = tempDir()
  const repo = stubRepo(dir)
  const head = repo.head
  const loop = join(dir, 'loop')
  appendEvent(join(loop, 'events.jsonl'), {
    item: 12,
    head,
    row: 'in-progress-head-clean',
    act: 'review'
  })
  // The state such a tick leaves: an intent saying the worker started, and no outcome row anywhere.
  mkdirSync(join(loop, 'intent'), { recursive: true })
  writeFileSync(
    join(loop, 'intent', '12.json'),
    JSON.stringify({
      item: 12,
      row: 'any-worker-stalled',
      act: 'dispatch',
      head,
      at: new Date().toISOString(),
      started: true,
      dispatchId: 'dispatch:new',
      mailed: true
    })
  )
  runTick(stubTick(dir, stalledBoard()), loop, repo.dir)

  const calls = readFileSync(join(dir, 'calls.log'), 'utf8')
  expect(calls).not.toContain('worker-start')
  // The stop belonged to the dispatch that already happened, so a resumed act does not stop it again.
  expect(calls).not.toContain('worker-stop')
  // The link the dead tick never mailed is the one thing still owed; the status mail is not sent twice.
  const sends = readFileSync(join(dir, 'send.log'), 'utf8')
  expect(sends).toContain('#12 link the dispatch')
  expect(sends).toContain('bot item link 12 dispatch:new')
  expect(sends).not.toContain('bot item comment 12')

  expect(readEventLog(join(loop, 'events.jsonl')).at(-1)).toMatchObject({
    item: 12,
    row: 'any-worker-stalled',
    ok: true
  })
  expect(existsSync(join(loop, 'intent', '12.json'))).toBe(false)
})

it('replays no intent under the global hold, which says nothing transitions (§4)', () => {
  const dir = tempDir()
  const repo = stubRepo(dir)
  const head = repo.head
  const loop = join(dir, 'loop')
  appendEvent(join(loop, 'events.jsonl'), {
    item: 12,
    head,
    row: 'in-progress-head-clean',
    act: 'review'
  })
  mkdirSync(join(loop, 'intent'), { recursive: true })
  writeFileSync(
    join(loop, 'intent', '12.json'),
    JSON.stringify({
      item: 12,
      row: 'any-worker-stalled',
      act: 'dispatch',
      head,
      at: new Date().toISOString(),
      started: true,
      dispatchId: 'dispatch:new',
      mailed: false
    })
  )
  setHold(join(loop, 'bot-system'), { held: true, reason: 'release in flight', by: 'Hermes' })
  runTick(stubTick(dir, stalledBoard()), loop, repo.dir)

  // The owed link mail is the one thing the replay sends, and the hold is what stops it being sent.
  expect(existsSync(join(dir, 'send.log'))).toBe(false)
  expect(readFileSync(join(dir, 'calls.log'), 'utf8')).not.toContain('worker-start')
  expect(existsSync(join(loop, 'intent', '12.json'))).toBe(true)
  setHold(join(loop, 'bot-system'), { held: false })
})

it('resumes the owed link when the stop the same tick made already settled the old worker', () => {
  const dir = tempDir()
  const repo = stubRepo(dir)
  const head = repo.head
  const loop = join(dir, 'loop')
  appendEvent(join(loop, 'events.jsonl'), {
    item: 12,
    head,
    row: 'in-progress-head-clean',
    act: 'review'
  })
  // The two facts §4's own row cannot survive: the confirmed stop settled the link (`stopped`, no report), and
  // the failed link mail already logged an `ok:false` row, which spends the one re-dispatch.
  appendEvent(join(loop, 'events.jsonl'), {
    item: 12,
    head,
    row: 'any-worker-stalled',
    act: 'dispatch',
    ok: false
  })
  mkdirSync(join(loop, 'intent'), { recursive: true })
  writeFileSync(
    join(loop, 'intent', '12.json'),
    JSON.stringify({
      item: 12,
      row: 'any-worker-stalled',
      act: 'dispatch',
      head,
      at: new Date().toISOString(),
      started: true,
      dispatchId: 'dispatch:new',
      mailed: true
    })
  )
  runTick(stubTick(dir, stalledBoard({ linkState: 'stopped' })), loop, repo.dir)

  const calls = readFileSync(join(dir, 'calls.log'), 'utf8')
  expect(calls).not.toContain('worker-start')
  expect(readFileSync(join(dir, 'send.log'), 'utf8')).toContain('bot item link 12 dispatch:new')
  expect(readEventLog(join(loop, 'events.jsonl')).at(-1)).toMatchObject({
    item: 12,
    row: 'any-worker-stalled',
    ok: true
  })
  expect(existsSync(join(loop, 'intent', '12.json'))).toBe(false)
})

it('retries an act that failed before its worker start, and sends only what did not go', () => {
  const dir = tempDir()
  const repo = stubRepo(dir)
  const head = repo.head
  const loop = join(dir, 'loop')
  const cli = stubTick(dir, {
    botName: 'Hermes',
    items: [
      {
        number: 12,
        title: 'feat: a branch',
        description: 'Why: because.',
        status: 'working',
        doneMeans: 'auto',
        version: 5,
        lastActivityAt: Date.now(),
        owner: { botId: 'b1', name: 'Hermes' },
        links: []
      }
    ]
  })
  storeHeadReport({ dir: loop, number: 12, head, cheapChecks: 'fail', failing: ['a.test.ts'] })

  writeFileSync(join(dir, 'fail-send'), 'the mail is refused')
  runTick(cli, loop, repo.dir)
  expect(readFileSync(join(dir, 'calls.log'), 'utf8')).not.toContain('worker-start')
  expect(readEventLog(join(loop, 'events.jsonl')).at(-1)).toMatchObject({
    row: 'in-progress-cheap-fail',
    ok: false
  })

  rmSync(join(dir, 'fail-send'))
  runTick(cli, loop, repo.dir)
  const calls = readFileSync(join(dir, 'calls.log'), 'utf8').trim().split('\n')
  expect(calls.filter((call) => call === 'worker-start')).toHaveLength(1)
  expect(readEventLog(join(loop, 'events.jsonl')).at(-1)).toMatchObject({
    row: 'in-progress-cheap-fail',
    ok: true
  })
})

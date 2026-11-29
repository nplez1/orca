import { execFileSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { RECORD_FENCE, setLineProblems } from '../../local/lib/bot-status-mail.mjs'
import {
  alreadyActed,
  appendEvent,
  artifactCovers,
  ciState,
  countCaps,
  dispositionFor,
  guardedFiles,
  itemHead,
  claimed,
  parseDisposition,
  parseItemList,
  parseWorkerShow,
  pullRequestOf,
  readEventLog,
  readVerdictArtifact,
  stageOf,
  storeVerdictAnswer,
  workerFacts
} from '../../local/lib/loop-records.mjs'
import { parseIssueRef, parsePrRef } from '../../local/lib/gh-reads.mjs'
import { VERDICT_FENCE } from '../../local/review-packets/verdict.mjs'
import {
  dispatchArgv,
  linkLine,
  mailFor,
  recordFor,
  reviewSpec,
  taskSpec
} from '../../local/lib/loop-acts.mjs'
import {
  DISPATCHABLE,
  changedFilesAgainst,
  gitHead,
  parseArgs as parseLoopArgs,
  readBoard,
  takeLock
} from '../../local/loop-step.mjs'

const HEAD = 'c'.repeat(40)
const NOW = Date.parse('2026-11-28T12:00:00Z')
const MINUTE = 60_000
const dirs = []

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'orca-loop-step-'))
  dirs.push(dir)
  return dir
}

/** A stand-in for `orca-np`: records its argv and answers with the next canned page. */
function stubOrca(dir, pages) {
  pages.forEach((page, index) => writeFileSync(join(dir, `page-${String(index + 1)}.json`), page))
  const log = join(dir, 'argv.log')
  const cli = join(dir, 'orca-stub.sh')
  writeFileSync(
    cli,
    `#!/bin/bash\nprintf '%s\\n' "$*" >> '${log}'\ncalls=$(wc -l < '${log}' | tr -d ' ')\npage='${dir}/page-'$calls'.json'\nif [ -f "$page" ]; then cat "$page"; else cat '${dir}/page-1.json'; fi\n`
  )
  chmodSync(cli, 0o755)
  return { cli, log }
}

function verdictAnswer(findings) {
  return `Verdict.\n\n\`\`\`${VERDICT_FENCE}\n${JSON.stringify({ findings })}\n\`\`\`\n`
}

// ------------------------------------------------------------------ the disposition (§5, §9)

it("parses §5's disposition enum out of doneMeans, and refuses anything else", () => {
  expect(parseDisposition('auto')).toBe('auto')
  expect(parseDisposition('pr-only')).toBe('pr-only')
  expect(parseDisposition('PR-ONLY')).toBe('pr-only')
  expect(parseDisposition('disposition: auto')).toBe('auto')
  expect(parseDisposition('')).toBeNull()
  expect(parseDisposition(null)).toBeNull()
  // A whole-line enum: prose that starts with the word is not a disposition, and §5 refuses a guess.
  expect(parseDisposition('auto only if Nathan agrees')).toBeNull()
  expect(parseDisposition('ship it when green')).toBeNull()
})

it('forces pr-only on a guarded path, and refuses to guess when the diff is unreadable', () => {
  const forced = dispositionFor({ doneMeans: 'auto', changedFiles: ['local/loop-step.mjs'] })
  expect(forced).toMatchObject({ disposition: 'pr-only', declared: 'auto', forced: true })
  expect(forced.guarded).toEqual(['local/loop-step.mjs'])

  expect(dispositionFor({ doneMeans: 'auto', changedFiles: ['src/main/git.ts'] })).toMatchObject({
    disposition: 'auto',
    forced: false
  })
  expect(guardedFiles(['AGENTS.md', '.github/workflows/fork-pr-gates.yml', 'docs/x.md'])).toEqual([
    'AGENTS.md',
    '.github/workflows/fork-pr-gates.yml'
  ])
  // An unreadable diff is not "nothing is guarded": it is a disposition nobody can state.
  expect(dispositionFor({ doneMeans: 'auto', changedFiles: null })).toMatchObject({
    disposition: null,
    unreadable: true
  })
})

// ------------------------------------------------------------------ the records

it("counts §10's caps from the loop's own log, because nothing else holds them (§12)", () => {
  const events = [
    { item: 3, row: 'gates-fail-fixable', act: 'fix', at: '2026-11-28T10:00:00Z' },
    { item: 3, row: 'gates-fail-fixable', act: 'fix', at: '2026-11-28T11:00:00Z' },
    { item: 3, row: 'any-worker-stalled', act: 'dispatch', at: '2026-11-28T11:30:00Z' },
    { item: 3, row: 'in-progress-head-clean', act: 'review', at: '2026-11-28T11:40:00Z' },
    { item: 4, row: 'gates-fail-fixable', act: 'fix', at: '2026-11-28T11:00:00Z' }
  ]
  const caps = countCaps(events, 3, Date.parse('2026-11-28T12:00:00Z'))
  // Every act that starts a worker counts, not only `dispatch`: a fix and a review are turns too.
  // `workerStarts` is the per-day, per-board number §10 caps at 10, so it counts every item's starts.
  expect(caps).toMatchObject({ gateAttempts: 2, workerTurns: 4, workerRetries: 1, workerStarts: 5 })
})

it('spends a row once per head, so a 2-minute ticker is not thirty wakes an hour (§12)', () => {
  const events = [{ item: 3, row: 'in-progress-head-clean', act: 'review', head: HEAD }]
  expect(alreadyActed(events, { item: 3, row: 'in-progress-head-clean', head: HEAD })).toBe(true)
  expect(
    alreadyActed(events, { item: 3, row: 'in-progress-head-clean', head: 'd'.repeat(40) })
  ).toBe(false)
  expect(alreadyActed(events, { item: 4, row: 'in-progress-head-clean', head: HEAD })).toBe(false)
})

it('reads the head per item, never the checkout the ticker runs in', () => {
  const events = [
    { item: 3, head: 'a'.repeat(40) },
    { item: 4, head: 'b'.repeat(40) },
    { item: 3, head: 'c'.repeat(40) },
    { item: 5, head: null }
  ]
  expect(itemHead(events, 3)).toBe('c'.repeat(40))
  expect(itemHead(events, 4)).toBe('b'.repeat(40))
  expect(itemHead(events, 5)).toBeNull()
  expect(itemHead([], 3)).toBeNull()
})

it('calls an item claimed when a worker was started for it, not when it moved', () => {
  expect(claimed({ status: 'working', links: [] })).toBe(false)
  expect(claimed({ status: 'working', links: [{ kind: 'dispatch', ref: 'dispatch:a' }] })).toBe(
    true
  )
})

it('derives the stage from the newest record rather than storing it (an item carries only a status)', () => {
  const planned = { status: 'planned', links: [] }
  const working = { status: 'working', links: [{ kind: 'dispatch', ref: 'dispatch:abc' }] }
  const artifact = { head: HEAD, rounds: 1, findings: [] }
  const gates = { verdict: 'pass' }
  const pr = { number: 7, state: 'open' }

  expect(stageOf({ item: planned })).toBe('planned')
  expect(stageOf({ item: working })).toBe('fix')
  expect(stageOf({ item: working, artifact })).toBe('review')
  expect(stageOf({ item: working, artifact, gates })).toBe('gates')
  expect(stageOf({ item: working, artifact, gates, pr })).toBe('pr-open')
  expect(stageOf({ item: working, artifact, gates, pr, merge: { state: 'in-flight' } })).toBe(
    'merging'
  )
  expect(stageOf({ item: working, artifact, gates, pr: { ...pr, state: 'merged' } })).toBe('merged')
  // A PR closed without merging is neither open nor merged, and no §4 row describes it.
  expect(stageOf({ item: working, artifact, gates, pr: { ...pr, state: 'closed' } })).toBe(
    'pr-closed'
  )
})

it('reads a tolerant board, stores its statuses back, and throws on a refusal (§3 fact 1)', () => {
  const page =
    '{"botName":"workflow-monitor","items":[{"number":1,"status":"in_progress"}],"nextCursor":"c2"}'
  expect(parseItemList(page)).toEqual({
    botName: 'workflow-monitor',
    items: [{ number: 1, status: 'working' }],
    nextCursor: 'c2'
  })
  // `orca-np --json` wraps every payload; a reader that ignored the envelope would read an empty board.
  expect(parseItemList(`{"id":"x","ok":true,"result":${page}}`).items[0].status).toBe('working')
  expect(parseItemList('{"items":[]}')).toMatchObject({ items: [], nextCursor: null })
  expect(() =>
    parseItemList('{"ok":false,"error":{"code":"invalid_argument","message":"No bot named x"}}')
  ).toThrow(/No bot named x/)
  // A success whose payload is not a board is not an empty board either.
  expect(() => parseItemList('{"ok":true,"result":{"items":"nope"}}')).toThrow(/not a list/)
})

it("reads a worker's liveness in the host's own vocabulary, and calls a parked worker parked", () => {
  const shown = parseWorkerShow(
    JSON.stringify({
      id: 'workers.show',
      ok: true,
      result: {
        dispatch: { id: 'dispatch:abc', status: 'running' },
        worker: { state: 'working' },
        projection: {
          liveness: { verdict: 'live' },
          evidence: { lastObservedAt: 1_700_000_000_000 }
        },
        observation: { agentWait: { source: 'hook' } }
      }
    })
  )
  expect(shown).toMatchObject({ dispatchId: 'dispatch:abc', liveness: 'live', waiting: true })
  expect(shown.lastObservedAt).toBe(1_700_000_000_000)
  expect(parseWorkerShow('{}')).toMatchObject({ liveness: null, waiting: false })
})

it('calls a worker dead only when the record and the host agree it is over', () => {
  const link = { kind: 'dispatch', ref: 'dispatch:a', latest: 'dispatch:b', state: 'working' }
  const live = workerFacts({
    shown: { liveness: 'live', lastObservedAt: NOW - 30 * MINUTE },
    link,
    now: NOW
  })
  expect(live).toMatchObject({
    dead: false,
    liveness: 'live',
    silentMinutes: 30,
    livenessChecked: true,
    seek: 'dispatch:b'
  })

  // `exited` is what the host says about a worker it released, so on its own it is not death: the item's
  // record has to say the worker is gone, and it must have left no report.
  const exited = workerFacts({ shown: { liveness: 'exited', lastObservedAt: NOW }, link, now: NOW })
  expect(exited.dead).toBe(false)
  const finished = workerFacts({
    shown: { liveness: 'exited', lastObservedAt: NOW },
    link: { ...link, state: 'completed', report: { subject: 'done', body: null } },
    now: NOW
  })
  expect(finished.dead).toBe(false)

  const stopped = workerFacts({
    shown: { liveness: 'unverifiable', lastObservedAt: NOW },
    link: { ...link, state: 'stopped' },
    now: NOW
  })
  expect(stopped.dead).toBe(true)

  // A chat-mode worker with no hook stream has no lastObservedAt: silence is not inferred from its start.
  const unread = workerFacts({ shown: null, link, now: NOW })
  expect(unread).toMatchObject({ livenessChecked: false, silentMinutes: null, dead: false })
})

it('turns check states into one CI word, and does not read a cancelled check as green', () => {
  expect(ciState([{ state: 'SUCCESS' }, { state: 'SKIPPED' }])).toBe('green')
  expect(ciState([{ state: 'SUCCESS' }, { state: 'FAILURE' }])).toBe('red')
  expect(ciState([{ state: 'CANCELLED' }])).toBe('red')
  expect(ciState([{ state: 'ACTION_REQUIRED' }])).toBe('red')
  expect(ciState([{ state: 'IN_PROGRESS' }])).toBe('pending')
  expect(ciState([])).toBe('pending')
})

it('finds the PR and the issue a chain of links points at', () => {
  const links = [
    {
      kind: 'url',
      ref: 'https://github.com/nplez1/orca/issues/12',
      issue: { title: 'x', state: 'closed' }
    },
    { kind: 'dispatch', ref: 'dispatch:a', pr: null },
    { kind: 'pr', ref: 'nplez1/orca#7', pr: { shown: true, number: 7, state: 'open' } }
  ]
  expect(pullRequestOf(links)).toMatchObject({ number: 7, ref: 'nplez1/orca#7' })
  expect(pullRequestOf([])).toBeNull()
  expect(parsePrRef('nplez1/orca#7')).toEqual({ repo: 'nplez1/orca', number: 7 })
  expect(parsePrRef('https://github.com/nplez1/orca/pull/42')).toEqual({
    repo: 'nplez1/orca',
    number: 42
  })
  expect(parsePrRef('nothing')).toBeNull()
  expect(parseIssueRef('https://github.com/nplez1/orca/issues/12')).toEqual({
    repo: 'nplez1/orca',
    number: 12
  })
})

it('survives a torn log line instead of losing the log', () => {
  const dir = tempDir()
  const log = join(dir, 'events.jsonl')
  appendEvent(log, { item: 1, row: 'x' })
  writeFileSync(log, `${readFileSync(log, 'utf8')}{"item":2,"row":\n`)
  expect(readEventLog(log)).toEqual([{ item: 1, row: 'x' }])
  expect(readEventLog(join(dir, 'absent.jsonl'))).toEqual([])
})

it("stores §6's verdict artifact by head SHA, counts the round, and reads it back", () => {
  const dir = tempDir()
  const first = storeVerdictAnswer({
    dir,
    head: HEAD,
    number: 12,
    answer: verdictAnswer([{ severity: 'SHOULD-FIX', file: 'src/a.ts', title: 'a leak' }])
  })
  expect(first.ok).toBe(true)
  expect(first.artifact.rounds).toBe(1)
  const second = storeVerdictAnswer({
    dir,
    head: 'e'.repeat(40),
    number: 12,
    answer: verdictAnswer([{ severity: 'MINOR', file: 'src/a.ts' }])
  })
  // Rounds are derived from what was recorded, because a hardcoded 1 makes stop 1 unreachable.
  expect(second.artifact.rounds).toBe(2)
  expect(second.artifact.roundHeads).toEqual([HEAD, 'e'.repeat(40)])

  const artifact = readVerdictArtifact(dir, HEAD)
  expect(artifact).toMatchObject({ head: HEAD, item: 12, rounds: 1 })
  expect(artifact.findings).toEqual([
    { severity: 'SHOULD-FIX', file: 'src/a.ts', resolved: false, title: 'a leak' }
  ])

  const refused = storeVerdictAnswer({
    dir,
    head: HEAD,
    number: 12,
    answer: 'no verdict block here'
  })
  expect(refused.ok).toBe(false)
  // A corrupt artifact is a missing verdict, never a clean one.
  writeFileSync(join(dir, 'review', `${HEAD.slice(0, 12)}.json`), '{not json')
  expect(readVerdictArtifact(dir, HEAD)).toBeNull()
})

it("covers a later head only through §6's rule, never by assuming it", () => {
  const artifact = {
    head: HEAD,
    rounds: 1,
    findings: [{ severity: 'MINOR', file: 'src/a.ts' }]
  }
  expect(artifactCovers(artifact, HEAD, null)).toBe(true)
  expect(artifactCovers(artifact, 'f'.repeat(40), ['src/a.ts'])).toBe(true)
  expect(artifactCovers(artifact, 'f'.repeat(40), ['src/main/git.ts'])).toBe(false)
  expect(artifactCovers(artifact, 'f'.repeat(40), null)).toBe(false)
  expect(artifactCovers(null, HEAD, [])).toBe(false)
})

// ------------------------------------------------------------------ the acts

it('dispatches without --item, because the host refuses that flag to a botless script (§3 fact 1)', () => {
  const options = { orca: 'orca-np', agent: 'claude', worktree: 'new-child' }
  const argv = dispatchArgv({ decision: { act: 'fix' }, item: { number: 12 }, options })
  expect(argv.slice(0, 5)).toEqual(['orca-np', 'orchestration', 'worker-start', '--spec-file', '-'])
  expect(argv).not.toContain('--item')
  expect(argv[argv.indexOf('--name') + 1]).toBe('item-12-fix')
  expect(DISPATCHABLE.has('open-pr')).toBe(false)
})

it("dispatches a review to §6's reviewer, with the effort §6 names", () => {
  const options = { orca: 'orca-np', agent: 'claude', worktree: 'new-child' }
  const argv = dispatchArgv({ decision: { act: 'review' }, item: { number: 12 }, options })
  // `--model` is the CLI's own alias, exactly as review-packets/run.mjs passes it.
  expect(argv[argv.indexOf('--model') + 1]).toBe('opus')
  expect(argv[argv.indexOf('--effort') + 1]).toBe('high')
})

it('mails the dispatch link it cannot make itself', () => {
  expect(linkLine({ dispatchId: 'dispatch:abc', number: 12 })).toBe(
    'orca-np bot item link 12 dispatch:abc'
  )
  expect(linkLine({ dispatchId: 'abc', number: 12 })).toBe('orca-np bot item link 12 dispatch:abc')
  expect(linkLine({ dispatchId: null, number: 12 })).toBeNull()
})

it("writes a task statement that states the session's limits and the disposition", () => {
  const spec = taskSpec({
    item: { number: 12, title: 'fix(git): stop the loop', description: 'Why: it loops.' },
    decision: { stage: 'fix', note: 'cheap checks failed' },
    disposition: 'auto'
  })
  expect(spec).toContain('# Item #12: fix(git): stop the loop')
  expect(spec).toContain('Do not merge')
  expect(spec).toContain('Disposition: auto')
  expect(spec).toContain('Assumptions')
})

it('writes a review statement that is read-only and names the contract', () => {
  const spec = reviewSpec({ item: { number: 12, title: 'feat: a branch' }, head: { sha: HEAD } })
  expect(spec).toContain('Read-only')
  expect(spec).toContain('BLOCKER, SHOULD-FIX, MINOR or NIT')
  expect(spec).toContain(HEAD)
  expect(spec).not.toContain('Own this branch')
})

it("records a transition as one line the bot can paste, in the CLI's own words", () => {
  const line = recordFor(
    {
      stop: null,
      status: 'working',
      act: 'fix',
      note: 'cheap checks failed on cccccccccc: pnpm tc',
      wait: null,
      reason: null
    },
    { number: 12, expectedVersion: 7 }
  )
  // `working` is stored; `in-progress` is what the flag takes, and `--status working` is refused.
  expect(line).toBe(
    "orca-np bot item set 12 --expected-version 7 --status in-progress --note 'cheap checks failed on cccccccccc: pnpm tc'"
  )
  expect(setLineProblems({ status: 'working', note: 'ok' })).toEqual([])
})

it("records needs-you with the CLI's hyphen, and a canceled item with its reason", () => {
  const needs = recordFor(
    { stop: null, status: 'needs_you', act: 'stop', note: 'a stop', wait: null, reason: null },
    { number: 4 }
  )
  expect(needs).toContain('--status needs-you')
  const canceled = recordFor(
    {
      stop: null,
      status: 'canceled',
      act: 'close',
      note: 'the issue closed',
      wait: null,
      reason: 'the issue was closed mid-flight'
    },
    { number: 4 }
  )
  expect(canceled).toContain('--status canceled')
  expect(canceled).toContain("--reason 'the issue was closed mid-flight'")
})

it('records a waiting transition with the waker it names (§ bot item set requires --note)', () => {
  const line = recordFor(
    {
      stop: null,
      status: 'waiting',
      act: 'wait-base-repair',
      note: 'the failure reproduces on the base',
      wait: 'the base repair; base-health re-runs the failing identity',
      reason: null
    },
    { number: 12 }
  )
  expect(line).toContain('--status waiting --note')
  expect(line).toContain('base repair')
})

it('comments instead of setting a status when the transition changes none', () => {
  const line = recordFor(
    {
      stop: null,
      status: null,
      act: 'dispatch',
      note: 're-dispatch once',
      wait: null,
      reason: null
    },
    { number: 12 }
  )
  expect(line).toContain('bot item comment 12 --text')
})

it("mails a stop through §7's own table, and anything else as a status line with the write", () => {
  const stop = mailFor({
    decision: { stop: 1, row: 'review-rounds-exhausted', note: 'two rounds, findings open' },
    item: { number: 12 },
    evidence: ['R2 on cccccccccc: 1 SHOULD-FIX open']
  })
  expect(stop.subject).toBe('Stop 1: non-minor findings open after 2 rounds')
  expect(stop.body).toContain('R2 on cccccccccc: 1 SHOULD-FIX open')
  expect(stop.shelf).toContain('--for bot:Hermes')

  const plain = mailFor({
    decision: {
      stop: null,
      row: 'in-progress-head-clean',
      note: 'head is reported and clean',
      act: 'review',
      actor: 'loop-step',
      stage: 'review',
      status: 'working',
      also: [],
      recheck: null,
      hold: false,
      wait: null,
      reason: null
    },
    item: { number: 12, version: 5 },
    expectedVersion: 5,
    evidence: ['status working, stage fix, disposition auto'],
    link: 'orca-np bot item link 12 dispatch:abc'
  })
  expect(plain.subject).toBe('#12 review: in-progress-head-clean')
  expect(plain.body).toContain(`\`\`\`${RECORD_FENCE}`)
  expect(plain.body).toContain('bot item set 12 --expected-version 5 --status in-progress')
  expect(plain.body).toContain('bot item link 12 dispatch:abc')
  expect(plain.record).toContain('bot item set 12')
})

it('reads every page the board offers, and reports a board it could not finish', async () => {
  const dir = tempDir()
  const { cli, log } = stubOrca(dir, [
    JSON.stringify({
      ok: true,
      result: {
        botName: 'workflow-monitor',
        items: [{ number: 1, status: 'in_progress' }],
        nextCursor: 'c2'
      }
    }),
    JSON.stringify({
      ok: true,
      result: { botName: 'workflow-monitor', items: [{ number: 2, status: 'planned' }] }
    })
  ])
  const board = await readBoard({ orca: cli, bot: 'workflow-monitor' })
  expect(board.items.map((entry) => entry.number)).toEqual([1, 2])
  expect(board.items[0].status).toBe('working')
  expect(board.truncated).toBe(false)
  const argv = readFileSync(log, 'utf8').trim().split('\n')
  expect(argv[0]).toContain('bot item list --bot workflow-monitor --all --limit 100 --json')
  expect(argv[1]).toContain('--cursor c2')
})

// ------------------------------------------------------------------ the tick's guards

it('takes the tick lock once, and reclaims one a dead tick left behind', () => {
  const dir = tempDir()
  const lock = takeLock(dir, NOW)
  expect(lock).toBeTruthy()
  expect(takeLock(dir, NOW + MINUTE)).toBeNull()
  // A lock older than its deadline is a tick that died: keeping it would stop the loop for good.
  expect(takeLock(dir, NOW + 11 * MINUTE)).toBeTruthy()
})

it("reads the repo's own head and diff, and refuses to guess a diff it cannot read", () => {
  expect(gitHead()).toMatch(/^[0-9a-f]{40}$/)
  // The branch's own diff is readable; an unreadable one is null rather than empty, so §5 can refuse.
  expect(changedFilesAgainst('HEAD')).toEqual(expect.any(Array))
  expect(changedFilesAgainst(null)).toBeNull()
  expect(changedFilesAgainst('a-revision-that-does-not-exist')).toBeNull()
  expect(changedFilesAgainst('origin/main')).toEqual(expect.any(Array))
})

it('refuses a usage mistake rather than acting on a guessed default', () => {
  expect(() => parseLoopArgs(['--nonsense'])).toThrow(/unknown argument/)
  expect(() => parseLoopArgs(['--item', 'zero'])).toThrow(/item number/)
  expect(() => parseLoopArgs(['--record-verdict', 'answer.md'])).toThrow(/needs --head/)
  expect(() => parseLoopArgs(['--record-verdict', 'answer.md', '--head', HEAD])).toThrow(
    /needs --item/
  )
  expect(parseLoopArgs(['--act', '--item', '12'])).toMatchObject({ act: true, item: 12 })
  expect(parseLoopArgs(['--record-verdict', 'a.md', '--head', HEAD, '--item', '12'])).toMatchObject(
    {
      item: 12,
      head: HEAD
    }
  )
})

it('is runnable: the CLI answers --help without touching the board', () => {
  const out = execFileSync(process.execPath, ['local/loop-step.mjs', '--help'], {
    cwd: new URL('../..', import.meta.url).pathname,
    encoding: 'utf8'
  })
  expect(out).toContain('node local/loop-step.mjs')
  expect(out).toContain('--act')
})

// ------------------------------------------------------------------ the tick, end to end

/**
 * A stand-in for `orca-np` answering the four calls a tick makes, recording what it was asked. Why a real
 * subprocess: the dispatch and the mail are argv this code builds, and a stub is the only way to assert
 * them without a bot — and the last time this test was missing, a stdin option that hangs on the real CLI
 * went unnoticed.
 */
function stubTick(dir, board) {
  writeFileSync(join(dir, 'board.json'), JSON.stringify({ ok: true, result: board }))
  writeFileSync(
    join(dir, 'worker.json'),
    JSON.stringify({
      ok: true,
      result: {
        dispatch: { id: 'dispatch:abc', status: 'running' },
        worker: { state: 'working' },
        projection: {
          liveness: { verdict: 'live' },
          evidence: { lastObservedAt: Date.now() - 25 * 60_000 }
        }
      }
    })
  )
  const cli = join(dir, 'orca-tick.sh')
  writeFileSync(
    cli,
    `#!/bin/bash
echo "$2" >> '${dir}/calls.log'
case "$2" in
  item) cat '${dir}/board.json' ;;
  send) { printf '%s\\n' "$*"; cat; printf -- '---\\n'; } >> '${dir}/send.log'; echo '{"ok":true,"result":{}}' ;;
  worker-start) { printf '%s\\n' "$*"; cat; } > '${dir}/worker.log'; echo '{"ok":true,"result":{"dispatchId":"dispatch:new"}}' ;;
  worker-stop) echo '{"ok":true,"result":{}}' ;;
  worker-show) cat '${dir}/worker.json' ;;
  *) echo '{"ok":false,"error":{"code":"unexpected","message":"unexpected call"}}'; exit 1 ;;
esac
`
  )
  chmodSync(cli, 0o755)
  return cli
}

it('dispatches a stalled worker once, without --item, and mails the link it cannot make', () => {
  const dir = tempDir()
  const head = gitHead()
  const loop = join(dir, 'loop')
  // The item's own head, recorded by an earlier tick: never the checkout this process happens to be in.
  appendEvent(join(loop, 'events.jsonl'), {
    item: 12,
    head,
    row: 'in-progress-head-clean',
    act: 'review'
  })
  const cli = stubTick(dir, {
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
            state: 'working',
            startedAt: Date.now() - 30 * 60_000
          }
        ]
      }
    ]
  })
  execFileSync(
    process.execPath,
    ['local/loop-step.mjs', '--orca', cli, '--act', '--loop-dir', loop, '--bot', 'Hermes'],
    { cwd: new URL('../..', import.meta.url).pathname, encoding: 'utf8' }
  )

  // §4 asks for a confirmed stop before the one re-dispatch, so the stop comes first in the call order.
  const calls = readFileSync(join(dir, 'calls.log'), 'utf8').trim().split('\n')
  expect(calls.indexOf('worker-stop')).toBeGreaterThan(-1)
  expect(calls.indexOf('worker-stop')).toBeLessThan(calls.indexOf('worker-start'))

  const worker = readFileSync(join(dir, 'worker.log'), 'utf8')
  expect(worker).toContain('orchestration worker-start --spec-file -')
  // `worker-start --item` is refused to a botless caller (§3 fact 1), so it must not be asked for.
  expect(worker).not.toContain('--item')
  expect(worker).toContain('--name item-12-dispatch')
  expect(worker).toContain('# Item #12: feat: a branch')

  const sends = readFileSync(join(dir, 'send.log'), 'utf8')
  expect(sends).toContain('orchestration send --to bot:Hermes --item 12 --type status')
  // §4: the re-dispatch changes no status, so the record is a comment; the link is a second, exact line.
  expect(sends).toContain('bot item comment 12 --text')
  expect(sends).toContain('bot item link 12 dispatch:new')

  const events = readEventLog(join(loop, 'events.jsonl'))
  expect(events.at(-1)).toMatchObject({
    item: 12,
    row: 'any-worker-stalled',
    act: 'dispatch',
    head
  })
})

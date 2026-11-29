import { execFileSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { RECORD_FENCE, setLineProblems } from '../../local/lib/bot-status-mail.mjs'
import {
  appendEvent,
  buildState,
  countCaps,
  dispositionFor,
  guardedFiles,
  parseDisposition,
  parseItemList,
  pullRequestOf,
  readEventLog,
  readVerdictArtifact,
  stageOf,
  storeVerdictAnswer,
  ciState,
  issueStateOf,
  parseWorkerShow
} from '../../local/lib/loop-records.mjs'
import { VERDICT_FENCE } from '../../local/review-packets/verdict.mjs'
import {
  DISPATCHABLE,
  dispatchArgv,
  mailFor,
  parseArgs,
  readBoard,
  recordFor,
  taskSpec
} from '../../local/loop-step.mjs'

const HEAD = 'c'.repeat(40)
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
  const next = join(dir, 'page-1.json')
  writeFileSync(
    cli,
    `#!/bin/bash\nprintf '%s\\n' "$*" >> '${log}'\ncalls=$(wc -l < '${log}' | tr -d ' ')\npage='${dir}/page-'$calls'.json'\nif [ -f "$page" ]; then cat "$page"; else cat '${next}'; fi\n`
  )
  chmodSync(cli, 0o755)
  return { cli, log }
}

function verdictAnswer(findings, extra = {}) {
  return `Verdict.\n\n\`\`\`${VERDICT_FENCE}\n${JSON.stringify({ findings, ...extra })}\n\`\`\`\n`
}

// ------------------------------------------------------------------ the disposition (§5, §9)

it("parses §5's disposition enum out of doneMeans, and refuses anything else", () => {
  expect(parseDisposition('auto')).toBe('auto')
  expect(parseDisposition('pr-only')).toBe('pr-only')
  expect(parseDisposition('PR-ONLY')).toBe('pr-only')
  expect(parseDisposition('disposition: auto\nmerged after the loop')).toBe('auto')
  expect(parseDisposition('')).toBeNull()
  expect(parseDisposition(null)).toBeNull()
  expect(parseDisposition('ship it when green')).toBeNull()
})

it('forces pr-only on a guarded path, and says which path did it (§9 guarded-paths)', () => {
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
})

// ------------------------------------------------------------------ the records

it("counts §10's caps from the loop's own log, because nothing else holds them (§12)", () => {
  const events = [
    { item: 3, row: 'gates-fail-fixable', act: 'fix', at: '2026-11-28T10:00:00Z' },
    { item: 3, row: 'gates-fail-fixable', act: 'fix', at: '2026-11-28T11:00:00Z' },
    { item: 3, row: 'any-worker-stalled', act: 'dispatch', at: '2026-11-28T11:30:00Z' },
    { item: 4, row: 'gates-fail-fixable', act: 'fix', at: '2026-11-28T11:00:00Z' }
  ]
  const caps = countCaps(events, 3, Date.parse('2026-11-28T12:00:00Z'))
  expect(caps).toEqual({ gateAttempts: 2, workerTurns: 3, workerStarts: 1 })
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
})

it('reads a tolerant board and never trusts a field it did not get', () => {
  expect(
    parseItemList('{"botName":"workflow-monitor","items":[{"number":1}],"nextCursor":"c2"}')
  ).toEqual({
    botName: 'workflow-monitor',
    items: [{ number: 1 }],
    nextCursor: 'c2'
  })
  expect(parseItemList('{"items":[]}')).toMatchObject({ items: [], nextCursor: null })
  expect(parseItemList('{"nonsense":true}')).toMatchObject({ items: [], nextCursor: null })
})

it("reads a worker's liveness, and calls a parked worker parked, not stalled", () => {
  const shown = parseWorkerShow(
    JSON.stringify({
      dispatch: { id: 'dispatch:abc', status: 'running' },
      worker: { state: 'working' },
      projection: {
        liveness: { verdict: 'alive' },
        evidence: { lastObservedAt: 1_700_000_000_000 }
      },
      observation: { agentWait: { source: 'hook' } }
    })
  )
  expect(shown).toMatchObject({ dispatchId: 'dispatch:abc', liveness: 'alive', waiting: true })
  expect(shown.lastObservedAt).toBe(1_700_000_000_000)
  expect(parseWorkerShow('{}')).toMatchObject({ liveness: null, waiting: false })
})

it('turns check states into one CI word', () => {
  expect(ciState([{ state: 'SUCCESS' }, { state: 'SKIPPED' }])).toBe('green')
  expect(ciState([{ state: 'SUCCESS' }, { state: 'FAILURE' }])).toBe('red')
  expect(ciState([{ state: 'IN_PROGRESS' }])).toBe('pending')
  expect(ciState([])).toBe('pending')
})

it('finds the PR a chain of links points at, and the issue state the board carries', () => {
  const links = [
    {
      kind: 'url',
      ref: 'https://github.com/nplez1/orca/issues/12',
      issue: { title: 'x', state: 'closed' }
    },
    { kind: 'dispatch', ref: 'dispatch:a', pr: null },
    { kind: 'pr', ref: 'nplez1/orca#7', pr: { shown: true, number: 7, state: 'open' } }
  ]
  expect(pullRequestOf(links)).toMatchObject({ number: 7 })
  expect(pullRequestOf([])).toBeNull()
  expect(issueStateOf(links)).toBe('closed')
  expect(issueStateOf([])).toBe('open')
})

it('survives a torn log line instead of losing the log', () => {
  const dir = tempDir()
  const log = join(dir, 'events.jsonl')
  appendEvent(log, { item: 1, row: 'x' })
  writeFileSync(log, `${readFileSync(log, 'utf8')}{"item":2,"row":\n`)
  expect(readEventLog(log)).toEqual([{ item: 1, row: 'x' }])
  expect(readEventLog(join(dir, 'absent.jsonl'))).toEqual([])
})

it("stores §6's verdict artifact by head SHA and reads it back", () => {
  const dir = tempDir()
  const stored = storeVerdictAnswer({
    dir,
    head: HEAD,
    answer: verdictAnswer([{ severity: 'SHOULD-FIX', file: 'src/a.ts', title: 'a leak' }]),
    rounds: 2
  })
  expect(stored.ok).toBe(true)
  const artifact = readVerdictArtifact(dir, HEAD)
  expect(artifact).toMatchObject({ head: HEAD, rounds: 2 })
  expect(artifact.findings).toEqual([
    { severity: 'SHOULD-FIX', file: 'src/a.ts', resolved: false, title: 'a leak' }
  ])

  const refused = storeVerdictAnswer({ dir, head: HEAD, answer: 'no verdict block here' })
  expect(refused.ok).toBe(false)
  // A corrupt artifact is a missing verdict, never a clean one.
  writeFileSync(join(dir, 'review', `${HEAD.slice(0, 12)}.json`), '{not json')
  expect(readVerdictArtifact(dir, HEAD)).toBeNull()
})

it('folds hold, merge hold and claim into the state record', () => {
  const state = buildState({
    item: { status: 'working', doneMeans: 'auto', links: [] },
    stage: 'gates',
    gates: { verdict: 'pass' },
    mergeHold: true
  })
  expect(state.hold).toBe(true)
  expect(state.claim.taken).toBe(true)
  expect(state.disposition).toBeNull()
})

// ------------------------------------------------------------------ the acts

it('builds the worker-start dispatch with the item it belongs to', () => {
  const options = { orca: 'orca-np', agent: 'claude', worktree: 'new-child' }
  const argv = dispatchArgv({ decision: { act: 'fix' }, item: { number: 12 }, options })
  expect(argv.slice(0, 5)).toEqual(['orca-np', 'orchestration', 'worker-start', '--spec-file', '-'])
  expect(argv).toContain('--item')
  expect(argv[argv.indexOf('--item') + 1]).toBe('12')
  expect(argv[argv.indexOf('--name') + 1]).toBe('item-12-fix')
  expect(DISPATCHABLE.has('open-pr')).toBe(false)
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

it('records a transition as one line the bot can paste, valid on arrival', () => {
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
  expect(line).toBe(
    "orca-np bot item set 12 --expected-version 7 --status working --note 'cheap checks failed on cccccccccc: pnpm tc'"
  )
  expect(
    setLineProblems({ status: 'working', note: 'cheap checks failed on cccccccccc: pnpm tc' })
  ).toEqual([])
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
    item: { number: 12 },
    evidence: ['status working, stage fix, disposition auto']
  })
  expect(plain.subject).toBe('#12 review: in-progress-head-clean')
  expect(plain.body).toContain(`\`\`\`${RECORD_FENCE}`)
  expect(plain.body).toContain('orca-np bot item set 12 --status working')
  expect(plain.record).toContain('bot item set 12')
})

// ------------------------------------------------------------------ the tick's reads

it('reads every page the board offers, and reports a board it could not finish', async () => {
  const dir = tempDir()
  const { cli, log } = stubOrca(dir, [
    JSON.stringify({
      ok: true,
      result: { botName: 'workflow-monitor', items: [{ number: 1 }], nextCursor: 'c2' }
    }),
    JSON.stringify({ ok: true, result: { botName: 'workflow-monitor', items: [{ number: 2 }] } })
  ])
  const board = await readBoard({ orca: cli, bot: 'workflow-monitor' })
  expect(board.items.map((item) => item.number)).toEqual([1, 2])
  expect(board.truncated).toBe(false)
  const argv = readFileSync(log, 'utf8').trim().split('\n')
  expect(argv[0]).toContain('bot item list --bot workflow-monitor --all --limit 100 --json')
  expect(argv[1]).toContain('--cursor c2')
})

it('refuses a usage mistake rather than acting on a guessed default', () => {
  expect(() => parseArgs(['--nonsense'])).toThrow(/unknown argument/)
  expect(() => parseArgs(['--item', 'zero'])).toThrow(/item number/)
  expect(() => parseArgs(['--record-verdict', 'answer.md'])).toThrow(/needs --head/)
  expect(parseArgs(['--act', '--item', '12'])).toMatchObject({ act: true, item: 12 })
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
 * A stand-in for `orca-np` that answers the three calls a tick makes and records what it was asked.
 * Why a real subprocess: the dispatch and the mail are argv this file builds, and a stub is the only way
 * to assert them without a bot.
 */
function stubTick(dir, board) {
  writeFileSync(join(dir, 'board.json'), JSON.stringify({ ok: true, result: board }))
  writeFileSync(
    join(dir, 'worker.json'),
    JSON.stringify({
      ok: true,
      result: {
        dispatch: { id: 'dispatch:abc', status: 'running' },
        worker: { state: 'stopped' },
        projection: {
          liveness: { verdict: 'alive' },
          evidence: { lastObservedAt: Date.now() - 25 * 60_000 }
        }
      }
    })
  )
  const cli = join(dir, 'orca-tick.sh')
  writeFileSync(
    cli,
    `#!/bin/bash
case "$2" in
  item) cat '${dir}/board.json' ;;
  send) { printf '%s\\n' "$*"; cat; } > '${dir}/send.log'; echo '{"ok":true,"result":{}}' ;;
  worker-start) { printf '%s\\n' "$*"; cat; } > '${dir}/worker.log'; echo '{"ok":true,"result":{"dispatchId":"dispatch:new"}}' ;;
  worker-show) cat '${dir}/worker.json' ;;
  *) echo '{"ok":false,"error":{"code":"unexpected","message":"unexpected call"}}'; exit 1 ;;
esac
`
  )
  chmodSync(cli, 0o755)
  return cli
}

function tick(dir, cli, extra = []) {
  return execFileSync(
    process.execPath,
    [
      'local/loop-step.mjs',
      '--orca',
      cli,
      '--act',
      '--loop-dir',
      join(dir, 'loop'),
      '--bot',
      'Hermes',
      ...extra
    ],
    { cwd: new URL('../..', import.meta.url).pathname, encoding: 'utf8' }
  )
}

it('closes an item whose issue left the pipeline, and mails the write it cannot make itself (§3 fact 1)', () => {
  const dir = tempDir()
  const cli = stubTick(dir, {
    botName: 'Hermes',
    items: [
      {
        number: 12,
        title: 'fix(git): stop the loop',
        status: 'working',
        doneMeans: 'auto',
        version: 3,
        lastActivityAt: Date.now(),
        owner: { botId: 'b1', name: 'Hermes' },
        links: [
          {
            kind: 'url',
            ref: 'https://github.com/nplez1/orca/issues/9',
            issue: { title: 'x', state: 'closed' }
          }
        ]
      }
    ]
  })
  tick(dir, cli)

  const send = readFileSync(join(dir, 'send.log'), 'utf8')
  expect(send).toContain('orchestration send --to bot:Hermes --item 12 --type status')
  expect(send).toContain('bot item set 12 --status canceled')
  expect(send).toContain("--reason 'the issue was closed mid-flight'")
  expect(send).toContain('```orca-bot-record')

  const events = readEventLog(join(dir, 'loop', 'events.jsonl'))
  expect(events).toHaveLength(1)
  expect(events[0]).toMatchObject({
    item: 12,
    row: 'any-issue-closed',
    act: 'close',
    status: 'canceled'
  })
})

it('dispatches a stalled worker once with worker-start, and records the re-dispatch on the item', () => {
  const dir = tempDir()
  const cli = stubTick(dir, {
    botName: 'Hermes',
    items: [
      {
        number: 7,
        title: 'feat: a branch',
        description: 'Why: because.',
        status: 'working',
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
  tick(dir, cli)

  const worker = readFileSync(join(dir, 'worker.log'), 'utf8')
  expect(worker).toContain('orchestration worker-start --spec-file -')
  expect(worker).toContain('--item 7')
  expect(worker).toContain('--name item-7-dispatch')
  expect(worker).toContain('# Item #7: feat: a branch')
  expect(worker).toContain('Do not merge')

  // §4: the re-dispatch changes no status, so the record is a comment rather than a set.
  const send = readFileSync(join(dir, 'send.log'), 'utf8')
  expect(send).toContain('bot item comment 7 --text')

  expect(readEventLog(join(dir, 'loop', 'events.jsonl'))[0]).toMatchObject({
    item: 7,
    row: 'any-worker-stalled',
    act: 'dispatch'
  })
})

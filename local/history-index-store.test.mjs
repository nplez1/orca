// The store half of `history-index`: the transition log, the join across sources, the summary a bot
// reads, and the flags. Fixtures only — no source is contacted.
//
// What is pinned here is what the store *is*: one row per transition, a source that was not asked for
// saying so instead of reading as empty, and a head revision whose run, verdicts and transitions sit
// side by side.
//
//   node --test local/history-index-store.test.mjs
import assert from 'node:assert/strict'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  appendTransition,
  buildStore,
  defaultTransitionLogs,
  formatSummary,
  parseArgs,
  storePathFor,
  writeStore
} from './history-index.mjs'
import {
  aggregateRuns,
  aggregateSessions,
  aggregateTransitions,
  parseTransitionLog,
  runRecord,
  sessionRecord,
  transitionRow
} from './lib/history-sources.mjs'

const HIT = {
  sessionId: 'session-1',
  agent: 'claude',
  cwd: '/repo/orca',
  branch: 'nplez1/fix-flake',
  updatedAt: '2026-11-27T09:15:00.000Z',
  messageCount: 42
}

const NOW = new Date('2026-11-27T12:00:00.000Z')

function fixtureRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'orca-history-store-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

test('a transition row carries the seven keys, normalised and refused where it must be', () => {
  assert.deepEqual(
    transitionRow(
      { item: '42', pr: '118', head: 'abc1234', round: '2', cause: 'gate-red', cost: ' 12.5 ' },
      { now: NOW }
    ),
    {
      item: '42',
      pr: 118,
      head: 'abc1234',
      round: 2,
      cause: 'gate-red',
      cost: 12.5,
      time: '2026-11-27T12:00:00.000Z'
    }
  )
  assert.deepEqual(transitionRow({ item: '7', cause: 'merged' }, { now: NOW }), {
    item: '7',
    pr: null,
    head: null,
    round: null,
    cause: 'merged',
    cost: null,
    time: '2026-11-27T12:00:00.000Z'
  })
  // Why normalised: two rows written in different offsets have to sort, and strings do not sort by time.
  assert.equal(
    transitionRow({ item: '7', cause: 'x', time: '2026-11-27T12:00:00+02:00' }).time,
    '2026-11-27T10:00:00.000Z'
  )
  assert.equal(
    transitionRow({ item: '7', cause: 'x', cost: 'owner took 40m' }).cost,
    'owner took 40m'
  )
  assert.throws(() => transitionRow({ cause: 'x' }), /--item/)
  assert.throws(() => transitionRow({ item: '7' }), /--cause/)
  assert.throws(
    () => transitionRow({ item: '7', cause: 'x', pr: '11a' }),
    /--pr must be an integer/
  )
  assert.throws(() => transitionRow({ item: '7', cause: 'x', time: 'yesterday' }), /ISO timestamp/)
})

test('a log is read row by row, projected to its seven fields, and damage is reported', () => {
  const good = {
    item: '1',
    pr: 2,
    head: 'abc',
    round: 1,
    cause: 'gate-red',
    cost: 5,
    time: '2026-11-27T10:00:00.000Z'
  }
  const parsed = parseTransitionLog(
    [
      JSON.stringify({ ...good, extra: 'not part of the contract' }),
      '',
      'not json',
      JSON.stringify({ item: '2', cause: 'x' })
    ].join('\n'),
    { label: 'log' }
  )
  assert.equal(parsed.rows.length, 1)
  assert.deepEqual(Object.keys(parsed.rows[0]), [
    'item',
    'pr',
    'head',
    'round',
    'cause',
    'cost',
    'time'
  ])
  assert.deepEqual(parsed.problems, [
    'log:3 is not JSON',
    'log:4 is missing pr, head, round, cost, time'
  ])
})

test('transitions are counted by cause and round, with the cost they add up to', () => {
  const rows = [
    {
      item: '1',
      pr: 2,
      head: 'a',
      round: 1,
      cause: 'gate-red',
      cost: 5,
      time: '2026-11-27T10:00:00.000Z'
    },
    {
      item: '1',
      pr: 2,
      head: 'b',
      round: 2,
      cause: 'gate-red',
      cost: 7,
      time: '2026-11-27T11:00:00.000Z'
    },
    {
      item: '3',
      pr: null,
      head: null,
      round: null,
      cause: 'needs-you',
      cost: 'owner asked',
      time: '2026-11-26T09:00:00.000Z'
    }
  ]
  const transitions = aggregateTransitions({ rows })
  assert.equal(transitions.totals.rows, 3)
  assert.equal(transitions.totals.items, 2)
  assert.equal(transitions.totals.prs, 1)
  assert.equal(transitions.totals.cost, 12)
  assert.equal(transitions.totals.costRows, 2)
  assert.equal(transitions.totals.firstAt, '2026-11-26T09:00:00.000Z')
  assert.equal(transitions.totals.lastAt, '2026-11-27T11:00:00.000Z')
  assert.deepEqual(transitions.byCause, { 'gate-red': 2, 'needs-you': 1 })
  assert.deepEqual(transitions.byRound, { 1: 1, 2: 1, none: 1 })
})

test('--log-transition appends one row per call to the caller-named file', (t) => {
  const root = fixtureRoot(t)
  const file = join(root, 'nested', 'transitions.jsonl')
  assert.throws(() => appendTransition({ input: { item: '1', cause: 'x' } }), /needs --file/)

  appendTransition({ file, input: { item: '1', pr: '2', cause: 'gate-red' }, now: NOW })
  appendTransition({ file, input: { item: '1', pr: '2', cause: 'merged', cost: '3' }, now: NOW })
  const lines = readFileSync(file, 'utf8').trim().split('\n')
  assert.equal(lines.length, 2)
  assert.deepEqual(JSON.parse(lines[1]), {
    item: '1',
    pr: 2,
    head: null,
    round: null,
    cause: 'merged',
    cost: 3,
    time: '2026-11-27T12:00:00.000Z'
  })
})

test('the store joins runs, verdicts and transitions on the head they name', () => {
  const runs = aggregateRuns({
    runs: [
      runRecord({
        databaseId: 1,
        workflowName: 'unit-tests.yml',
        conclusion: 'failure',
        headSha: 'abc1234'
      })
    ]
  })
  const store = buildStore({
    sessions: aggregateSessions([sessionRecord(HIT)], { queries: ['flake'] }),
    runs,
    gates: {
      unit: {
        verdicts: 1,
        unreadable: 0,
        passed: 1,
        failed: 0,
        partial: 0,
        knownAllowlisted: 0,
        flakyReruns: 0,
        medianMs: 1000,
        records: [{ revision: 'abc1234', exitCode: 0, failed: 0, partial: false }]
      },
      lint: {
        verdicts: 1,
        knownRedSteps: 0,
        records: [{ revision: 'zzz9999', allPassed: true, knownRedSteps: [] }]
      },
      knownRed: null,
      problems: []
    },
    transitions: aggregateTransitions({
      rows: [
        transitionRow({ item: '1', head: 'abc1234', cause: 'gate-red', cost: 4 }, { now: NOW })
      ]
    }),
    generatedAt: '2026-11-27T12:00:00.000Z'
  })
  assert.equal(store.version, 1)
  const joined = store.joins.heads['abc1234']
  assert.deepEqual(joined.runs, ['1'])
  assert.deepEqual(joined.workflows, { 'unit-tests.yml': 1 })
  assert.deepEqual(joined.unitVerdicts, [{ exitCode: 0, failed: 0, partial: false }])
  assert.equal(joined.transitions[0].cause, 'gate-red')
  assert.equal(store.joins.heads['zzz9999'].lintVerdicts[0].allPassed, true)
})

test('a short --head joins the full revision it abbreviates', () => {
  const full = 'abc1234567890abcdef1234567890abcdef12345'
  const store = buildStore({
    sessions: null,
    runs: aggregateRuns({
      runs: [
        runRecord({
          databaseId: 7,
          workflowName: 'unit-tests.yml',
          conclusion: 'success',
          headSha: full
        })
      ]
    }),
    gates: {
      unit: { verdicts: 0, records: [] },
      lint: { verdicts: 0, records: [] },
      knownRed: null,
      problems: []
    },
    transitions: aggregateTransitions({
      rows: [transitionRow({ item: '1', head: full.slice(0, 7), cause: 'gate-red' }, { now: NOW })]
    }),
    generatedAt: '2026-11-27T12:00:00.000Z'
  })
  // Why one head: the loop logs `abc1234` and the run records the full SHA, and two keys for one
  // commit inflates the count and loses the join.
  assert.equal(store.joins.headsJoined, 1)
  assert.deepEqual(store.joins.heads[full].runs, ['7'])
  assert.equal(store.joins.heads[full].transitions[0].cause, 'gate-red')
})

test('a source that was not asked for says so instead of reading as an empty history', () => {
  const store = buildStore({
    sessions: null,
    runs: null,
    gates: {
      unit: { verdicts: 0, records: [] },
      lint: { verdicts: 0, records: [] },
      knownRed: null,
      problems: []
    },
    transitions: aggregateTransitions(),
    generatedAt: '2026-11-27T12:00:00.000Z'
  })
  assert.equal(store.sources.sessions.present, false)
  assert.equal(store.sources.sessions.skipped, 'no --query given')
  assert.equal(store.sources.runs.skipped, '--no-runs')

  const offByFlag = buildStore({
    sessions: null,
    runs: null,
    gates: null,
    transitions: null,
    skipped: { sessions: '--no-sessions', runs: '--no-runs' },
    generatedAt: '2026-11-27T12:00:00.000Z'
  })
  assert.equal(offByFlag.sources.sessions.skipped, '--no-sessions')
  const summary = formatSummary(store)
  assert.match(summary, /sessions: skipped/)
  assert.match(summary, /runs: skipped/)
  assert.match(summary, /joins: 0 head revision/)
})

test('the store summary names every section and counts the problems', () => {
  const store = buildStore({
    sessions: aggregateSessions([sessionRecord(HIT)], {
      queries: ['flake'],
      problems: ['orca search "x": no such host']
    }),
    runs: { ...aggregateRuns(), problems: [] },
    gates: {
      unit: {
        verdicts: 0,
        unreadable: 0,
        passed: 0,
        failed: 0,
        partial: 0,
        knownAllowlisted: 0,
        flakyReruns: 0,
        medianMs: null,
        records: []
      },
      lint: { verdicts: 0, knownRedSteps: 0, records: [] },
      knownRed: { entries: 3, flaky: 1, byClass: { 'foreign: upstream': 3 }, unhandledErrors: 0 },
      problems: []
    },
    transitions: aggregateTransitions(),
    generatedAt: '2026-11-27T12:00:00.000Z'
  })
  const summary = formatSummary(store)
  for (const section of ['sessions:', 'runs:', 'gates:', 'transitions:', 'joins:']) {
    assert.ok(summary.includes(section), `the summary omitted ${section}`)
  }
  assert.match(summary, /span\(s\) scrubbed/)
  assert.match(summary, /known-red: 3 entr/)
  assert.match(summary, /problems: 1/)
  assert.match(summary, /no such host/)

  const sections = formatSummary(store, ['runs'])
  assert.ok(!sections.includes('sessions:'))
  assert.ok(sections.includes('runs:'))
})

test('the store lands under the shared git dir, unless the caller names a path', (t) => {
  assert.equal(
    storePathFor({ commonDir: '/repo/.git', out: null }),
    join('/repo/.git', 'orca-history', 'index.json')
  )
  assert.equal(storePathFor({ commonDir: '/repo/.git', out: '/tmp/x.json' }), '/tmp/x.json')
  assert.equal(
    storePathFor({ commonDir: '.git', root: '/repo', out: null }),
    join('/repo', '.git', 'orca-history', 'index.json')
  )

  const root = fixtureRoot(t)
  writeStore(join(root, 'deep', 'index.json'), { version: 1 })
  assert.equal(JSON.parse(readFileSync(join(root, 'deep', 'index.json'), 'utf8')).version, 1)
  assert.deepEqual(readdirSync(join(root, 'deep')), ['index.json'], 'a temp file was left behind')
})

test('the default transition logs are the jsonl files beside the store', (t) => {
  const root = fixtureRoot(t)
  assert.deepEqual(defaultTransitionLogs(join(root, 'index.json')), [])
  mkdirSync(root, { recursive: true })
  writeFileSync(join(root, 'b.jsonl'), '')
  writeFileSync(join(root, 'a.jsonl'), '')
  writeFileSync(join(root, 'index.json'), '')
  assert.deepEqual(
    defaultTransitionLogs(join(root, 'index.json')).map((path) => path.slice(root.length + 1)),
    ['a.jsonl', 'b.jsonl']
  )
  assert.ok(existsSync(join(root, 'a.jsonl')))
})

test('the flags parse, and a value containing "=" stays whole', () => {
  const options = parseArgs([
    '--query',
    'flaky test',
    '--since',
    '2026-11-01T00:00:00Z',
    '--cause=a=b',
    '--out=/tmp/store.json',
    '--runs',
    '5',
    '--no-runs',
    '--section',
    'gates',
    '--agent',
    'claude'
  ])
  assert.deepEqual(options.query, ['flaky test'])
  assert.equal(options.since, '2026-11-01T00:00:00Z')
  assert.equal(options.cause, 'a=b')
  assert.equal(options.out, '/tmp/store.json')
  assert.equal(options.runLimit, 5)
  assert.equal(options.runs, false)
  assert.deepEqual(options.section, ['gates'])
  assert.deepEqual(options.agent, ['claude'])

  assert.throws(() => parseArgs(['--section', 'nope']), /--section takes one of/)
  assert.throws(() => parseArgs(['--runs', 'abc']), /positive integer/)
  assert.throws(() => parseArgs(['--unknown']), /unknown option/)
  assert.throws(() => parseArgs(['--query']), /needs a value/)
  assert.throws(() => parseArgs(['--json=1']), /takes no value/)
  // Why refused here: an unparsable --since silently disables the run filter, so it would read as
  // "no runs since" rather than as a mistake.
  assert.throws(() => parseArgs(['--since', 'last tuesday']), /ISO 8601 timestamp/)
  assert.throws(() => parseArgs(['--since', 'Nov 20, 2026']), /ISO 8601 timestamp/)
})

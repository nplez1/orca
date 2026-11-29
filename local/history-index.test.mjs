// `history-index` is a join, so the fixtures here are one recorded answer per source — a search
// envelope, a `gh` run list, a job list, a gate verdict, a lint marker, a transition log — pinned to
// what the store must then say. No source is contacted: every function under test takes text.
//
// Two rules are asserted rather than trusted: a session record keeps no transcript and its title has
// passed the secret scan, and nothing in the GitHub surface but a read can be invoked.
//
//   node --test local/history-index.test.mjs
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  appendTransition,
  buildStore,
  formatSummary,
  gatherGates,
  storePathFor
} from './history-index.mjs'
import {
  aggregateRuns,
  aggregateSessions,
  aggregateTransitions,
  assertReadOnlyGh,
  durationMs,
  failedStepOf,
  jobRecord,
  jobsApiPath,
  liftText,
  lintGateRecord,
  parseJobsPayload,
  parseRunsPayload,
  parseSearchEnvelope,
  parseTransitionLog,
  percentile,
  runListArgs,
  runRecord,
  runsApiPath,
  sessionRecord,
  shardOfJobName,
  transitionRow,
  unitGateRecord
} from './lib/history-sources.mjs'

const SECRET = 'ghp_abcdefghijklmnopqrst'

const HIT = {
  sessionId: 'session-1',
  agent: 'claude',
  title: `fix the flake ${SECRET}`,
  cwd: '/repo/orca',
  branch: 'nplez1/fix-flake',
  updatedAt: '2026-11-27T09:15:00.000Z',
  messageCount: 42,
  score: 1.5,
  evidence: { role: 'assistant', snippet: `the token is ${SECRET}` },
  resumeCommand: 'claude --resume session-1'
}

function fixtureRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'orca-history-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

/* ------------------------------------------------------------------ sessions */

test('a session keeps an aggregate and a scrubbed title, never its transcript', () => {
  const record = sessionRecord(HIT)
  assert.equal(record.sessionId, 'session-1')
  assert.equal(record.agent, 'claude')
  assert.equal(record.messages, 42)
  assert.equal(record.redactions, 1)
  assert.ok(!record.title.includes(SECRET), 'the credential survived the scan')
  assert.ok(!('evidence' in record), 'a transcript snippet was stored')
  assert.ok(!('resumeCommand' in record), 'an execution path was stored')
  assert.equal(liftText(undefined).text, null)
})

test('the search envelope is read under `result`, and every refusal names its cause', () => {
  const envelope = JSON.stringify({
    id: 'local',
    ok: true,
    result: { kind: 'results', hits: [HIT], page: { cursor: 'c1', hasMore: true } }
  })
  const parsed = parseSearchEnvelope(envelope)
  assert.equal(parsed.hits.length, 1)
  assert.equal(parsed.hasMore, true)
  assert.equal(parsed.cursor, 'c1')

  assert.equal(parseSearchEnvelope(JSON.stringify({ hits: [], page: {} })).hits.length, 0)
  assert.match(parseSearchEnvelope('not json').problem, /not JSON/)
  assert.match(
    parseSearchEnvelope(JSON.stringify({ result: { kind: 'unavailable', reason: 'not-ready' } }))
      .problem,
    /not-ready/
  )
  assert.match(
    parseSearchEnvelope(JSON.stringify({ result: { kind: 'stale-cursor' } })).problem,
    /rejected the cursor/
  )
})

test('sessions are counted by agent, path and day, newest first and bounded', () => {
  const records = [
    sessionRecord(HIT),
    sessionRecord({
      ...HIT,
      sessionId: 'session-2',
      agent: 'codex',
      updatedAt: '2026-11-26T22:00:00.000Z'
    }),
    sessionRecord({ ...HIT, sessionId: 'session-3', cwd: '/repo/other' })
  ]
  const sessions = aggregateSessions(records, { queries: ['flake'] })
  assert.equal(sessions.totals.sessions, 3)
  assert.equal(sessions.totals.messages, 126)
  assert.equal(sessions.totals.redactions, 3)
  assert.deepEqual(sessions.byAgent, { claude: 2, codex: 1 })
  assert.equal(sessions.byDay['2026-11-27'], 2)
  assert.equal(sessions.byDay['2026-11-26'], 1)
  assert.equal(sessions.byPath['/repo/orca'], 2)
  assert.deepEqual(sessions.queries, ['flake'])
  assert.equal(sessions.sessions[0].sessionId, 'session-1')

  const bounded = aggregateSessions(records, { maxRecords: 2 })
  assert.equal(bounded.sessions.length, 2)
  assert.equal(bounded.truncated, true)
})

/* ------------------------------------------------------------------ GitHub runs */

test('a GitHub query can only read, and the builders say so in their argv', () => {
  const args = runListArgs({ repo: 'nplez1/orca', limit: 5, created: '2026-11-01' })
  assert.deepEqual(args.slice(0, 2), ['run', 'list'])
  assert.ok(args.includes('--created'))
  assert.match(
    runsApiPath({ repo: 'nplez1/orca', since: '2026-11-01T00:00:00Z' }),
    /created=%3E%3D/
  )
  assert.match(jobsApiPath({ repo: 'nplez1/orca', runId: 7 }), /actions\/runs\/7\/jobs/)

  assert.throws(() => assertReadOnlyGh(['run', 'cancel', '7']), /read-only/)
  assert.throws(() => assertReadOnlyGh(['api', '/repos/o/r/actions/runs/7/cancel']), /read-only/)
  assert.throws(
    () => assertReadOnlyGh(['api', '/repos/o/r/actions/runs/7', '-X', 'POST']),
    /can write to GitHub/
  )
  assert.throws(() => assertReadOnlyGh(['pr', 'create']), /read-only/)
})

test('both `gh` run shapes normalise to one record with a duration and a conclusion', () => {
  const listed = parseRunsPayload(
    JSON.stringify([
      {
        databaseId: 4321,
        workflowName: 'unit-tests.yml',
        displayTitle: 'fix flake',
        conclusion: 'failure',
        status: 'completed',
        event: 'push',
        headBranch: 'nplez1/fix-flake',
        headSha: 'abc1234',
        createdAt: '2026-11-27T10:00:00Z',
        startedAt: '2026-11-27T10:01:00Z',
        updatedAt: '2026-11-27T10:11:00Z',
        url: 'https://example.test/runs/4321'
      }
    ])
  ).runs.map(runRecord)
  assert.equal(listed[0].runId, '4321')
  assert.equal(listed[0].workflow, 'unit-tests.yml')
  assert.equal(listed[0].durationMs, 10 * 60 * 1000)

  const api = parseRunsPayload(
    JSON.stringify({
      workflow_runs: [
        {
          id: 99,
          name: 'unit-tests',
          run_number: 12,
          run_attempt: 2,
          conclusion: 'success',
          status: 'completed',
          created_at: '2026-11-27T10:00:00Z',
          run_started_at: '2026-11-27T10:00:30Z',
          updated_at: '2026-11-27T10:02:30Z'
        }
      ]
    })
  ).runs.map(runRecord)
  assert.equal(api[0].runNumber, 12)
  assert.equal(api[0].attempt, 2)
  assert.equal(api[0].durationMs, 120_000)
  assert.equal(durationMs('2026-11-27T10:00:00Z', '2026-11-27T09:00:00Z'), null)
  assert.equal(parseRunsPayload('nope').problem, 'the workflow-run answer is not JSON')
})

test('a shard is read from the job name, and a failed step is named from its steps', () => {
  assert.deepEqual(shardOfJobName('Unit tests (3/8)'), { shard: 3, total: 8 })
  assert.deepEqual(shardOfJobName('Unit tests (shard 2 of 8)'), { shard: 2, total: 8 })
  assert.deepEqual(shardOfJobName('Unit tests (4)'), { shard: 4, total: null })
  assert.equal(shardOfJobName('relay_integration'), null)
  assert.equal(
    failedStepOf({
      steps: [
        { name: 'checkout', conclusion: 'success' },
        { name: 'run unit shard', conclusion: 'failure' },
        { name: 'upload report', conclusion: 'skipped' }
      ]
    }),
    'run unit shard'
  )
  assert.equal(failedStepOf({ steps: [{ name: 'checkout', conclusion: 'success' }] }), null)
})

test('runs join to their jobs, so a red run names the shard and the step that failed', () => {
  const runs = parseRunsPayload(
    JSON.stringify([
      {
        databaseId: 1,
        workflowName: 'unit-tests.yml',
        conclusion: 'failure',
        createdAt: '2026-11-27T10:00:00Z',
        startedAt: '2026-11-27T10:00:00Z',
        updatedAt: '2026-11-27T10:20:00Z'
      },
      {
        databaseId: 2,
        workflowName: 'gate-lint.yml',
        conclusion: 'success',
        createdAt: '2026-11-27T11:00:00Z',
        startedAt: '2026-11-27T11:00:00Z',
        updatedAt: '2026-11-27T11:05:00Z'
      }
    ])
  ).runs.map(runRecord)
  const jobs = parseJobsPayload(
    JSON.stringify({
      jobs: [
        {
          id: 10,
          run_id: 1,
          name: 'Unit tests (3/8)',
          conclusion: 'failure',
          started_at: '2026-11-27T10:01:00Z',
          completed_at: '2026-11-27T10:09:00Z',
          steps: [{ name: 'run unit shard', conclusion: 'failure' }]
        },
        { id: 11, run_id: 1, name: 'Unit tests (4/8)', conclusion: 'success', steps: [] },
        { id: 12, run_id: 2, name: 'lint', conclusion: 'success', steps: [] }
      ]
    })
  ).jobs.map((job) => jobRecord(job, runs[0]))

  const runs_ = aggregateRuns({ runs, jobs })
  assert.equal(runs_.totals.runs, 2)
  assert.equal(runs_.totals.failedRuns, 1)
  assert.equal(runs_.totals.successRuns, 1)
  assert.equal(runs_.totals.medianMs, 300_000)
  assert.deepEqual(runs_.byConclusion, { failure: 1, success: 1 })
  assert.equal(runs_.byWorkflow['unit-tests.yml'].failed, 1)
  assert.deepEqual(runs_.byShard['3'], {
    jobs: 1,
    failed: 1,
    failedSteps: { 'run unit shard': 1 }
  })
  assert.equal(runs_.byShard['4'].failed, 0)
  assert.deepEqual(runs_.failedSteps, { 'run unit shard': 1 })
  assert.equal(runs_.failures.length, 1)
  assert.equal(runs_.failures[0].shard, 3)
  assert.equal(runs_.failures[0].failedStep, 'run unit shard')
  assert.equal(runs_.failures[0].durationMs, 8 * 60 * 1000)
  assert.equal(percentile([], 0.5), null)
  assert.equal(percentile([5, 1, 3], 0.5), 3)
})

/* ------------------------------------------------------------------ gate history */

test('the gate caches are read as history: unit verdicts, lint markers and the known-red allowlist', (t) => {
  const commonDir = fixtureRoot(t)
  mkdirSync(join(commonDir, 'orca-gate'), { recursive: true })
  mkdirSync(join(commonDir, 'orca-lint'), { recursive: true })
  const revision = 'abc1234567890abcdef1234567890abcdef12345'
  writeFileSync(
    join(commonDir, 'orca-gate', `${revision.slice(0, 12)}-deadbeef.json`),
    JSON.stringify({
      revision,
      clean: true,
      exitCode: 0,
      counts: { passed: 12378, failed: 11, known: 11 },
      unexpected: [],
      flaky: [{ file: 'src/a.test.ts' }],
      elapsedMs: 1_412_000,
      recordedAt: '2026-11-27T08:00:00.000Z'
    })
  )
  writeFileSync(
    join(commonDir, 'orca-lint', `${revision.slice(0, 12)}.json`),
    JSON.stringify({
      revision,
      allPassed: true,
      failed: [],
      steps: ['oxlint', 'check:max-lines-ratchet'],
      recordedAt: '2026-11-27T08:30:00.000Z'
    })
  )
  const allowlist = join(commonDir, 'unit-known-red.json')
  writeFileSync(
    allowlist,
    JSON.stringify({
      recordedAt: '2026-11-26T00:00:00.000Z',
      entries: [
        { class: 'foreign: upstream', owner: 'upstream', flaky: true },
        { class: 'foreign: upstream', owner: 'upstream', flaky: false },
        { class: 'host-toolchain', owner: 'machine' }
      ],
      unhandledErrors: [{ headline: 'pool crash' }]
    })
  )

  const gates = gatherGates({ commonDir, allowlist })
  assert.deepEqual(gates.problems, [])
  assert.equal(gates.unit.verdicts, 1)
  assert.equal(gates.unit.passed, 1)
  assert.equal(gates.unit.knownAllowlisted, 11)
  assert.equal(gates.unit.flakyReruns, 1)
  assert.equal(gates.unit.medianMs, 1_412_000)
  assert.equal(gates.unit.records[0].revision, revision)
  assert.equal(gates.lint.verdicts, 1)
  assert.equal(gates.unit.passed + gates.lint.passed, 2)
  assert.deepEqual(gates.knownRed.byClass, { 'foreign: upstream': 2, 'host-toolchain': 1 })
  assert.equal(gates.knownRed.flaky, 1)
  assert.equal(gates.knownRed.unhandledErrors, 1)
})

test('a verdict and a marker normalise to the fields the store counts, and nothing else', () => {
  const unit = unitGateRecord({
    revision: 'abc',
    clean: false,
    exitCode: 3,
    counts: { passed: 10, failed: 2, known: 1 },
    unexpected: [{ file: 'a' }],
    flaky: [],
    unhandled: { blocking: [{ headline: 'x' }, { headline: 'y' }] },
    elapsedMs: 500,
    recordedAt: '2026-11-27T08:00:00.000Z',
    filtered: true
  })
  assert.deepEqual(unit, {
    revision: 'abc',
    clean: false,
    exitCode: 3,
    passed: 10,
    failed: 2,
    known: 1,
    unexpected: 1,
    flaky: 0,
    unhandledBlocking: 2,
    elapsedMs: 500,
    recordedAt: '2026-11-27T08:00:00.000Z',
    partial: true
  })
  assert.deepEqual(lintGateRecord({ revision: 'abc', allPassed: false, failed: ['oxlint'] }), {
    revision: 'abc',
    allPassed: false,
    failed: ['oxlint'],
    steps: 0,
    recordedAt: null
  })
})

/* ------------------------------------------------------------------ transitions */

test('a transition row always carries the seven keys, and refuses to invent the two that matter', () => {
  const now = new Date('2026-11-27T12:00:00.000Z')
  const row = transitionRow(
    { item: '42', pr: '118', head: 'abc1234', round: '2', cause: 'gate-red', cost: '12.5' },
    { now }
  )
  assert.deepEqual(row, {
    item: '42',
    pr: 118,
    head: 'abc1234',
    round: 2,
    cause: 'gate-red',
    cost: 12.5,
    time: '2026-11-27T12:00:00.000Z'
  })
  assert.deepEqual(transitionRow({ item: '7', cause: 'merged' }, { now }), {
    item: '7',
    pr: null,
    head: null,
    round: null,
    cause: 'merged',
    cost: null,
    time: '2026-11-27T12:00:00.000Z'
  })
  assert.equal(
    transitionRow({ item: '7', cause: 'x', cost: 'owner took 40m' }).cost,
    'owner took 40m'
  )
  assert.throws(() => transitionRow({ cause: 'x' }), /--item/)
  assert.throws(() => transitionRow({ item: '7' }), /--cause/)
  assert.throws(
    () => transitionRow({ item: '7', cause: 'x', pr: '118a' }),
    /--pr must be an integer/
  )
})

test('a log is read row by row, and a damaged line is reported instead of dropped', () => {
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
    [`${JSON.stringify(good)}`, '', 'not json', JSON.stringify({ item: '2', cause: 'x' })].join(
      '\n'
    ),
    { label: 'log' }
  )
  assert.equal(parsed.rows.length, 1)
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
  const now = new Date('2026-11-27T12:00:00.000Z')
  assert.throws(() => appendTransition({ input: { item: '1', cause: 'x' } }), /needs --file/)

  appendTransition({ file, input: { item: '1', pr: '2', cause: 'gate-red' }, now })
  appendTransition({ file, input: { item: '1', pr: '2', cause: 'merged', cost: '3' }, now })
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

/* ------------------------------------------------------------------ the store */

test('the store is one document, and its summary names every section and every problem', () => {
  const store = buildStore({
    sessions: aggregateSessions([sessionRecord(HIT)], { queries: ['flake'] }),
    runs: { ...aggregateRuns(), problems: [] },
    gates: { ...gatherGatesFixture() },
    transitions: aggregateTransitions({
      rows: [
        transitionRow(
          { item: '1', cause: 'gate-red', cost: 4 },
          { now: new Date('2026-11-27T12:00:00.000Z') }
        )
      ]
    }),
    generatedAt: '2026-11-27T12:00:00.000Z',
    problems: []
  })
  assert.equal(store.version, 1)
  assert.equal(store.sources.sessions.problems.length, 0)

  const summary = formatSummary(store)
  for (const section of ['sessions:', 'runs:', 'gates:', 'transitions:']) {
    assert.ok(summary.includes(section), `the summary omitted ${section}`)
  }
  assert.match(summary, /span\(s\) scrubbed/)
  assert.match(summary, /gate-red=1/)

  const withProblem = buildStore({
    sessions: aggregateSessions([], { problems: ['orca search "x": no such host'] }),
    runs: null,
    gates: null,
    transitions: null,
    generatedAt: '2026-11-27T12:00:00.000Z'
  })
  const problemSummary = formatSummary(withProblem)
  assert.match(problemSummary, /problems: 1/)
  assert.match(problemSummary, /no such host/)
})

test('the store lands under the shared git dir unless the caller names a path', () => {
  assert.equal(
    storePathFor({ commonDir: '/repo/.git', out: null }),
    join('/repo/.git', 'orca-history', 'index.json')
  )
  assert.equal(storePathFor({ commonDir: '/repo/.git', out: '/tmp/x.json' }), '/tmp/x.json')
  assert.equal(
    storePathFor({ commonDir: '.git', root: '/repo', out: null }),
    join('/repo', '.git', 'orca-history', 'index.json')
  )
})

/** An empty gate history, for the store-shape test above. */
function gatherGatesFixture() {
  return {
    unit: {
      verdicts: 0,
      passed: 0,
      failed: 0,
      partial: 0,
      knownAllowlisted: 0,
      flakyReruns: 0,
      medianMs: null,
      records: []
    },
    lint: { verdicts: 0, passed: 0, failed: 0, records: [] },
    knownRed: null,
    problems: []
  }
}

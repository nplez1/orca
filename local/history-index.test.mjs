// `history-index` is a join, so the fixtures here are one recorded answer per source — a search
// envelope, a `gh` run list, a job list, a gate verdict, a lint marker — pinned to what the store must
// then say. No source is contacted: every gatherer takes its command runner.
//
// Three rules are asserted rather than trusted: a session keeps no text it said, the secret scan runs
// before an identifier is stored, and only a read can reach GitHub.
//
// The store, the transition log and the flags are in `local/history-index-store.test.mjs`, because
// `max-lines` gives a `.test.mjs` the same budget as any other module.
//
//   node --test local/history-index.test.mjs
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { gatherGates, gatherRuns, gatherSessions } from './lib/history-gather.mjs'
import {
  aggregateRuns,
  aggregateSessions,
  assertReadOnlyGh,
  durationMs,
  failedStepOf,
  jobFamily,
  jobRecord,
  jobsApiPath,
  parseJobsPayload,
  parseRunsPayload,
  parseSearchEnvelope,
  runListArgs,
  runRecord,
  runsApiPath,
  sessionRecord,
  shardOfJobName
} from './lib/history-sources.mjs'
import { unitGateRecord } from './lib/history-gates.mjs'

const SECRET = 'ghp_abcdefghijklmnopqrst'

export const HIT = {
  sessionId: 'c00cd0bd-0000-4000-8000-000000000000',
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

export const baseOptions = {
  query: [],
  since: null,
  path: [],
  agent: [],
  searchLimit: 100,
  maxPages: 5,
  api: false,
  repo: 'nplez1/orca',
  runLimit: 30,
  jobLookups: 10
}

const envelope = (hits, page = { cursor: null, hasMore: false }, truncated = null) =>
  JSON.stringify({ id: 'local', ok: true, result: { kind: 'results', hits, page, truncated } })

export function fixtureRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'orca-history-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

/* ------------------------------------------------------------------ sessions */

test('a session keeps its key and its counts, and no text it said', () => {
  const record = sessionRecord(HIT)
  assert.equal(record.sessionId, HIT.sessionId)
  assert.equal(record.agent, 'claude')
  assert.equal(record.messages, 42)
  assert.equal(record.cwd, '/repo/orca')
  assert.ok(!('title' in record), 'a title is prose the session produced')
  assert.ok(!('evidence' in record), 'a transcript snippet was stored')
  assert.ok(!('resumeCommand' in record), 'an execution path was stored')
})

test('an identifier lifted from a session passes the secret scan first', () => {
  const record = sessionRecord({ ...HIT, cwd: `/repo/${SECRET}`, branch: `/heads/${SECRET}` })
  assert.ok(!record.cwd.includes(SECRET), `cwd kept the credential: ${record.cwd}`)
  assert.ok(!record.branch.includes(SECRET), 'branch kept the credential')
  assert.equal(record.redactions, 2)
})

test('sessions are deduped across queries, counted by day, and newest first', () => {
  const records = [
    sessionRecord(HIT),
    sessionRecord({ ...HIT, agent: 'codex', updatedAt: '2026-11-26T22:00:00.000Z' }),
    sessionRecord(HIT)
  ]
  const sessions = aggregateSessions(records, { queries: ['flake', 'flake'] })
  assert.equal(sessions.totals.sessions, 2)
  assert.equal(sessions.totals.messages, 84)
  assert.deepEqual(sessions.byAgent, { claude: 1, codex: 1 })
  assert.equal(sessions.byDay['2026-11-27'], 1)
  assert.equal(sessions.byDay['2026-11-26'], 1)
  assert.equal(sessions.sessions[0].sessionId, HIT.sessionId)
  const bounded = aggregateSessions(records, { maxRecords: 1 })
  assert.equal(bounded.sessions.length, 1)
  assert.equal(bounded.truncated.records, true)

  // Why: an id-less hit cannot be told apart from another id-less hit, so deduping on it would
  // undercount rather than dedupe.
  const anonymous = aggregateSessions([
    sessionRecord({ ...HIT, sessionId: null }),
    sessionRecord({ ...HIT, sessionId: null })
  ])
  assert.equal(anonymous.totals.sessions, 2)
})

test('the search envelope is read under `result`, and every refusal names its cause', () => {
  const parsed = parseSearchEnvelope(envelope([HIT], { cursor: 'c1', hasMore: true }))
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

test('no query means no session source, which is not the same as no sessions', () => {
  assert.equal(gatherSessions({ ...baseOptions }), null)
})

test('the session source pages on the cursor and marks the page cap it hit', () => {
  const asked = []
  const orca = (args) => {
    asked.push(args)
    return args.includes('--cursor')
      ? envelope([{ ...HIT, sessionId: 'second' }])
      : envelope([HIT], { cursor: 'page-2', hasMore: true })
  }
  const sessions = gatherSessions({ ...baseOptions, query: ['flake'], maxPages: 2 }, { orca })
  assert.equal(asked.length, 2)
  assert.ok(asked[0].includes('--limit') && asked[0].includes('100'))
  assert.deepEqual(
    sessions.sessions.map((session) => session.sessionId),
    ['c00cd0bd-0000-4000-8000-000000000000', 'second']
  )
  assert.equal(sessions.truncated.pages, false)

  const capped = gatherSessions({ ...baseOptions, query: ['flake'], maxPages: 1 }, { orca })
  assert.equal(capped.truncated.pages, true)

  // A host that says "more" and issues no cursor is still a partial count.
  const cursorless = gatherSessions(
    { ...baseOptions, query: ['flake'] },
    { orca: () => envelope([HIT], { cursor: null, hasMore: true }) }
  )
  assert.equal(cursorless.truncated.pages, true)
  assert.equal(cursorless.totals.sessions, 1)
})

test('a host that cannot search is a recorded problem, not an empty history', () => {
  const sessions = gatherSessions(
    { ...baseOptions, query: ['flake'] },
    { orca: () => JSON.stringify({ result: { kind: 'unavailable', reason: 'disabled' } }) }
  )
  assert.equal(sessions.totals.sessions, 0)
  assert.match(sessions.problems[0], /disabled/)
})

test('the filters the caller asked for reach the command line', () => {
  const asked = []
  gatherSessions(
    {
      ...baseOptions,
      query: ['flake'],
      since: '2026-11-01T00:00:00Z',
      path: ['/repo/orca'],
      agent: ['claude']
    },
    { orca: (args) => (asked.push(args), envelope([])) }
  )
  for (const flag of ['--since', '--path', '--agent', '--sort']) {
    assert.ok(asked[0].includes(flag), `the search never passed ${flag}`)
  }
})

/* ------------------------------------------------------------------ GitHub runs */

test('a GitHub query can only read, and only in the shapes a read takes', () => {
  assert.deepEqual(runListArgs({ repo: 'nplez1/orca', limit: 5 }).slice(0, 2), ['run', 'list'])
  assert.match(
    runsApiPath({ repo: 'nplez1/orca', since: '2026-11-01T00:00:00Z' }),
    /created=%3E%3D/
  )
  assert.match(jobsApiPath({ repo: 'nplez1/orca', runId: 7 }), /actions\/runs\/7\/jobs/)

  for (const args of [
    ['run', 'cancel', '7'],
    ['run', 'view', '7'],
    ['api', '/repos/o/r/actions/runs/7/cancel'],
    ['api', '/repos/o/r/actions/runs/7', '-f', 'name=x'],
    ['api', '/repos/o/r/actions/runs/7', '-X', 'POST'],
    ['pr', 'create'],
    ['run', 'list', '--method', 'POST'],
    ['run', 'list', '--limit']
  ]) {
    assert.throws(() => assertReadOnlyGh(args), undefined, args.join(' '))
  }
  assert.doesNotThrow(() =>
    assertReadOnlyGh(['run', 'list', '--repo', 'o/r', '--limit', '5', '--json', 'a,b'])
  )
})

test('both `gh` run shapes normalise to one record with a duration and a red verdict', () => {
  const listed = parseRunsPayload(
    JSON.stringify([
      {
        databaseId: 4321,
        number: 12,
        attempt: 2,
        workflowName: 'unit-tests.yml',
        displayTitle: 'fix flake',
        conclusion: 'timed_out',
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
  assert.equal(listed[0].runNumber, 12)
  assert.equal(listed[0].attempt, 2)
  assert.equal(listed[0].durationMs, 10 * 60 * 1000)
  assert.equal(listed[0].red, true, 'a timed-out run is red')

  const api = parseRunsPayload(
    JSON.stringify({
      workflow_runs: [
        {
          id: 99,
          name: 'unit-tests',
          conclusion: 'success',
          created_at: '2026-11-27T10:00:00Z',
          run_started_at: '2026-11-27T10:00:30Z',
          updated_at: '2026-11-27T10:02:30Z'
        }
      ]
    })
  ).runs.map(runRecord)
  assert.equal(api[0].durationMs, 120_000)
  assert.equal(api[0].red, false)
  assert.equal(durationMs('2026-11-27T10:00:00Z', '2026-11-27T09:00:00Z'), null)
  assert.equal(parseRunsPayload('nope').problem, 'the workflow-run answer is not JSON')
})

test('a shard is read from the job name this repo actually uses', () => {
  assert.deepEqual(shardOfJobName('tests node 24 3/8'), { shard: 3, total: 8 })
  assert.deepEqual(shardOfJobName('Unit tests (3/8)'), { shard: 3, total: 8 })
  assert.deepEqual(shardOfJobName('Unit tests (shard 2 of 8)'), { shard: 2, total: 8 })
  assert.equal(
    jobFamily({ name: 'tests node 24 3/8', shard: 3, shardTotal: 8 }),
    'tests node 24 · 3/8'
  )
  assert.equal(
    jobFamily({ name: 'tests node 22 3/8', shard: 3, shardTotal: 8 }),
    'tests node 22 · 3/8'
  )
  assert.equal(shardOfJobName('relay_integration'), null)
  assert.equal(shardOfJobName('Unit tests (4)'), null)
})

test('a failed step is named for every red conclusion, not only `failure`', () => {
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
  assert.equal(
    failedStepOf({ steps: [{ name: 'run unit shard', conclusion: 'cancelled' }] }),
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
        updatedAt: '2026-11-27T10:20:00Z',
        headSha: 'abc1234'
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
          name: 'tests node 24 3/8',
          conclusion: 'failure',
          started_at: '2026-11-27T10:01:00Z',
          completed_at: '2026-11-27T10:09:00Z',
          steps: [{ name: 'Test shard', conclusion: 'failure' }]
        },
        { id: 11, run_id: 1, name: 'tests node 24 4/8', conclusion: 'success', steps: [] }
      ]
    })
  ).jobs.map((job) => jobRecord(job, runs[0]))

  const summary = aggregateRuns({ runs, jobs })
  assert.equal(summary.totals.runs, 2)
  assert.equal(summary.totals.redRuns, 1)
  assert.equal(summary.totals.successRuns, 1)
  assert.equal(summary.totals.jobs, 2)
  assert.equal(summary.totals.medianMs, 300_000)
  assert.equal(summary.byWorkflow['unit-tests.yml'].red, 1)
  assert.deepEqual(summary.byShardOfRedRuns['unit-tests.yml · tests node 24 · 3/8'], {
    jobs: 1,
    red: 1,
    failedSteps: { 'Test shard': 1 }
  })
  assert.equal(summary.byShardOfRedRuns['unit-tests.yml · tests node 24 · 4/8'].red, 0)
  assert.deepEqual(summary.failedSteps, { 'Test shard': 1 })
  assert.equal(summary.failures[0].failedStep, 'Test shard')
  assert.equal(summary.failures[0].durationMs, 8 * 60 * 1000)
  assert.equal(summary.records.length, 2, 'the run records are kept so the store can join on head')
  assert.equal(summary.records[0].headSha, 'abc1234')
})

test('`--since` filters runs by timestamp, and only a red run costs a job lookup', () => {
  const calls = []
  const gh = (args) => {
    calls.push(args)
    if (args[0] === 'api') {
      return JSON.stringify({
        jobs: [{ id: 10, run_id: 1, name: 'tests node 24 1/8', conclusion: 'failure', steps: [] }]
      })
    }
    return JSON.stringify([
      {
        databaseId: 1,
        workflowName: 'unit-tests.yml',
        conclusion: 'failure',
        createdAt: '2026-11-27T10:00:00Z',
        startedAt: '2026-11-27T10:00:00Z',
        updatedAt: '2026-11-27T10:05:00Z'
      },
      {
        databaseId: 2,
        workflowName: 'unit-tests.yml',
        conclusion: 'success',
        createdAt: '2026-11-27T12:00:00Z',
        startedAt: '2026-11-27T12:00:00Z',
        updatedAt: '2026-11-27T12:05:00Z'
      },
      {
        databaseId: 3,
        workflowName: 'unit-tests.yml',
        conclusion: 'failure',
        createdAt: '2026-11-01T10:00:00Z',
        startedAt: '2026-11-01T10:00:00Z',
        updatedAt: '2026-11-01T10:05:00Z'
      }
    ])
  }
  const runs = gatherRuns({ ...baseOptions, since: '2026-11-20T00:00:00Z', jobLookups: 1 }, { gh })
  assert.equal(runs.totals.runs, 2, 'the run created before --since is out of the window')
  const created = calls[0][calls[0].indexOf('--created') + 1]
  assert.equal(created, '>=2026-11-20', 'a bare day would return that one calendar day')
  assert.equal(calls.filter((args) => args[0] === 'api').length, 1)
  assert.deepEqual(runs.problems, [])

  const failed = gatherRuns(
    { ...baseOptions, runLimit: 3 },
    {
      gh: () => {
        throw Object.assign(new Error('boom'), { stderr: 'gh: not logged in\n' })
      }
    }
  )
  assert.equal(failed.totals.runs, 0)
  assert.match(failed.problems[0], /not logged in/)
})

/* ------------------------------------------------------------------ gate history */

test('the gate caches are history: verdicts, lint markers, the allowlist, and what cannot be read', (t) => {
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
    join(commonDir, 'orca-gate', 'damaged-deadbeef.json'),
    JSON.stringify({ revision: 'deadbeef', clean: true, counts: { passed: 1 } })
  )
  writeFileSync(
    join(commonDir, 'orca-lint', `${revision.slice(0, 12)}.json`),
    JSON.stringify({
      revision,
      allPassed: true,
      knownRedSteps: ['check:max-lines-ratchet'],
      failed: [],
      steps: ['oxlint', 'check:max-lines-ratchet'],
      recordedAt: '2026-11-27T08:30:00.000Z'
    })
  )
  const allowlist = join(commonDir, 'unit-known-red.json')
  writeFileSync(
    allowlist,
    JSON.stringify({
      entries: [
        { class: 'foreign: upstream', owner: 'upstream', flaky: true },
        { class: 'host-toolchain', owner: 'machine' }
      ],
      unhandledErrors: [{ headline: 'pool crash' }]
    })
  )

  const gates = gatherGates({ commonDir, allowlist })
  assert.equal(gates.unit.verdicts, 1)
  assert.equal(gates.unit.unreadable, 1)
  assert.equal(gates.unit.knownAllowlisted, 11)
  assert.equal(gates.unit.flakyReruns, 1)
  assert.equal(gates.unit.medianMs, 1_412_000)
  assert.equal(gates.unit.records[0].revision, revision)
  assert.equal(gates.lint.verdicts, 1)
  assert.equal(gates.lint.knownRedSteps, 1)
  assert.deepEqual(gates.knownRed.byClass, { 'foreign: upstream': 1, 'host-toolchain': 1 })
  assert.equal(gates.knownRed.flaky, 1)
  assert.equal(gates.knownRed.unhandledErrors, 1)
  assert.equal(gates.problems.length, 1)
  assert.match(gates.problems[0], /no exit code/)
})

test('a verdict without an integer exit code is unreadable, never a PASS', () => {
  // Why all four: Number(null), Number('') and Number(false) are 0, so coercing first would report a
  // PASS for each of them — the finding this assertion exists to keep fixed.
  for (const exitCode of [undefined, null, '', false]) {
    assert.equal(unitGateRecord({ revision: 'abc', exitCode }).exitCode, null, String(exitCode))
  }
  assert.equal(unitGateRecord({ revision: 'abc', exitCode: 0 }).exitCode, 0)
  assert.equal(unitGateRecord({ revision: 'abc', exitCode: 3 }).exitCode, 3)
  assert.equal(unitGateRecord({ revision: 'abc', exitCode: '0' }).exitCode, null)
})

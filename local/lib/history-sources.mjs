/**
 * The pure half of `local/history-index.mjs`: parse each history source, lift only aggregates out of
 * it, and join them into one store.
 *
 * Why the parsing lives here: every one of these shapes is a third party's (`orca search --json`,
 * `gh run list`, `gh api .../runs/:id/jobs`, the gate caches), so they are pinned by fixtures rather
 * than by a shell-out. Nothing in this module runs a process or reads a file.
 *
 * Three rules from the spec are enforced here rather than remembered by a caller:
 * - a session contributes counts and its key, never text from the transcript. `title` is prose lifted
 *   from a session, so it is not stored at all; a bot that wants the topic re-queries the host. The
 *   identifiers that are stored (`cwd`, `branch`, the queries) pass `pty-transcript-secret-scan.mjs`
 *   first, and `sessionId` is the one exception because the scan replaces the UUID it would need.
 * - a run is red by `RED_CONCLUSIONS`, the same set `check-fork-lane-red.mjs` reports on, so a hung
 *   shard cannot read as green here while it reads as red there.
 * - the GitHub surface is read-only: `assertReadOnlyGh` admits `run list`'s own flags and a bare
 *   `api <path>`, and refuses everything else — including `api` with a field flag, which `gh`
 *   silently turns into a POST.
 */
import { RED_CONCLUSIONS } from '../check-fork-lane-red.mjs'
import { redactTranscript } from '../../config/scripts/diagnostics/terminal-transcripts/pty-transcript-secret-scan.mjs'

export const STORE_VERSION = 1

/** A step that did not pass: `cancelled` is how a timed-out job's last step reads. */
const RED_STEP = new Set([...RED_CONCLUSIONS, 'cancelled'])
const READ_ONLY_API =
  /^\/repos\/[^/]+\/[^/]+\/(?:actions\/runs(?:\/\d+(?:\/jobs)?)?|branches\/[^/]+)(?:\?[^#]*)?$/
const RUN_LIST_FLAGS = new Set([
  '--repo',
  '--limit',
  '--json',
  '--created',
  '--branch',
  '--workflow'
])
const RUN_FIELDS = [
  'databaseId',
  'number',
  'attempt',
  'workflowName',
  'displayTitle',
  'conclusion',
  'status',
  'event',
  'headBranch',
  'headSha',
  'createdAt',
  'startedAt',
  'updatedAt',
  'url'
]

export const text = (value) => (typeof value === 'string' ? value : null)

export const bump = (map, key, amount = 1) => {
  if (key === null || key === undefined || key === '') {
    return
  }
  map[key] = (map[key] ?? 0) + amount
}

/* ------------------------------------------------------------------ redaction */

/**
 * The only way a free-text field leaves any source. Returns the redacted text and how many spans were
 * replaced, so the store can report that the scan ran and how much it removed.
 */
export function liftText(value) {
  if (typeof value !== 'string' || value === '') {
    return { text: null, redactions: 0 }
  }
  const { text: redacted, redacted: count } = redactTranscript(value)
  return { text: redacted, redactions: count }
}

/** A `gh`/`orca` message can carry a token too; it is stored redacted. */
export function liftProblem(value) {
  return liftText(String(value ?? '')).text ?? ''
}

/* ------------------------------------------------------------------ agent sessions */

/** The `orca search --json` envelope answers under `result`; an older host may send the answer bare. */
export function parseSearchEnvelope(source) {
  let parsed
  try {
    parsed = JSON.parse(String(source))
  } catch {
    return { problem: 'the search answer is not JSON' }
  }
  const result = parsed?.result ?? parsed
  if (result?.kind === 'unavailable') {
    return { problem: `the host cannot search its sessions: ${String(result.reason)}` }
  }
  if (result?.kind === 'stale-cursor' || result?.kind === 'malformed-cursor') {
    return { problem: `the host rejected the cursor (${String(result.kind)})` }
  }
  if (!Array.isArray(result?.hits)) {
    return { problem: 'the search answer holds no hits array' }
  }
  return {
    hits: result.hits,
    hasMore: result.page?.hasMore === true,
    cursor: text(result.page?.cursor),
    truncated: result.truncated ?? null
  }
}

/**
 * One session, minus its transcript: its key, who ran it, how much it said, and where. No title and
 * no evidence snippet, because both are text a session produced rather than a fact about it.
 */
export function sessionRecord(hit) {
  const cwd = liftText(text(hit?.cwd))
  const branch = liftText(text(hit?.branch))
  return {
    sessionId: text(hit?.sessionId),
    agent: text(hit?.agent),
    updatedAt: text(hit?.updatedAt),
    messages: Number(hit?.messageCount) || 0,
    cwd: cwd.text,
    branch: branch.text,
    redactions: cwd.redactions + branch.redactions
  }
}

export function aggregateSessions(
  records,
  { queries = [], problems = [], truncated = {}, maxRecords = 500 } = {}
) {
  const seen = new Map()
  // Why dedupe: two queries in one run overlap, and a session counted twice inflates every rate
  // computed from it. Why not on a missing id: every anonymous hit under one agent would collapse
  // into a single session, which undercounts instead.
  const deduped = records.map((record, index) =>
    record.sessionId
      ? [`${String(record.agent)}|${record.sessionId}`, record]
      : [`anonymous-${String(index)}`, record]
  )
  for (const [key, record] of deduped) {
    seen.set(key, record)
  }
  const ordered = [...seen.values()].sort((left, right) =>
    String(right.updatedAt ?? '').localeCompare(String(left.updatedAt ?? ''))
  )
  const byAgent = {}
  const byPath = {}
  const byBranch = {}
  const byDay = {}
  let redactions = 0
  let messages = 0
  for (const record of ordered) {
    redactions += record.redactions ?? 0
    messages += record.messages ?? 0
    bump(byAgent, record.agent)
    bump(byPath, record.cwd)
    bump(byBranch, record.branch)
    bump(byDay, record.updatedAt ? record.updatedAt.slice(0, 10) : null)
  }
  const liftedQueries = queries.map((query) => liftText(query))
  redactions += liftedQueries.reduce((sum, query) => sum + query.redactions, 0)
  return {
    queries: liftedQueries.map((query) => query.text),
    problems,
    totals: { sessions: ordered.length, messages, redactions },
    byAgent,
    byPath,
    byBranch,
    byDay,
    truncated: {
      records: ordered.length > maxRecords,
      pages: truncated.pages === true,
      host: truncated.host === true
    },
    sessions: ordered.slice(0, maxRecords)
  }
}

/* ------------------------------------------------------------------ GitHub runs */

export function assertReadOnlyGh(args) {
  const argv = Array.isArray(args) ? args.map(String) : []
  const [surface, second, ...rest] = argv
  if (surface === 'api') {
    // Why exactly two: `gh api` treats a field flag as a POST, so any argument beyond the path is a
    // write surface, not a filter.
    if (rest.length > 0 || typeof second !== 'string' || !READ_ONLY_API.test(second)) {
      throw new Error(`refusing to run gh ${argv.join(' ')}: history queries are read-only`)
    }
    return argv
  }
  if (surface !== 'run' || second !== 'list') {
    throw new Error(`refusing to run gh ${argv.join(' ')}: history queries are read-only`)
  }
  for (const [index, arg] of rest.entries()) {
    if (!(index % 2 === 0 ? RUN_LIST_FLAGS.has(arg) : !arg.startsWith('--'))) {
      throw new Error(`refusing to run gh ${argv.join(' ')}: ${arg} is not a run-list filter`)
    }
  }
  if (rest.length % 2 !== 0) {
    throw new Error(`refusing to run gh ${argv.join(' ')}: a filter has no value`)
  }
  return argv
}

export function runListArgs({ repo, limit = 30, created = null }) {
  return assertReadOnlyGh([
    'run',
    'list',
    '--repo',
    String(repo),
    '--limit',
    String(limit),
    '--json',
    RUN_FIELDS.join(','),
    ...(created ? ['--created', String(created)] : [])
  ])
}

export function runsApiPath({ repo, perPage = 100, since = null }) {
  const filter = since ? `&created=${encodeURIComponent(`>=${String(since)}`)}` : ''
  return `/repos/${String(repo)}/actions/runs?per_page=${String(perPage)}${filter}`
}

export function jobsApiPath({ repo, runId, perPage = 100 }) {
  return `/repos/${String(repo)}/actions/runs/${String(runId)}/jobs?per_page=${String(perPage)}`
}

/** Both shapes the two `gh` surfaces answer in: `run list`'s array, and the API's `workflow_runs`. */
export function parseRunsPayload(source) {
  let parsed
  try {
    parsed = JSON.parse(String(source))
  } catch {
    return { problem: 'the workflow-run answer is not JSON' }
  }
  const runs = Array.isArray(parsed) ? parsed : (parsed?.workflow_runs ?? [])
  if (!Array.isArray(runs)) {
    return { problem: 'the workflow-run answer holds no runs' }
  }
  return { runs }
}

export function parseJobsPayload(source) {
  let parsed
  try {
    parsed = JSON.parse(String(source))
  } catch {
    return { problem: 'the job answer is not JSON' }
  }
  return Array.isArray(parsed?.jobs)
    ? { jobs: parsed.jobs }
    : { problem: 'the job answer holds no jobs' }
}

/** `2026-11-27T10:00:00Z` twice → milliseconds, or null when either end is missing. */
export function durationMs(from, to) {
  const start = Date.parse(from ?? '')
  const end = Date.parse(to ?? '')
  return Number.isFinite(start) && Number.isFinite(end) && end >= start ? end - start : null
}

export function runRecord(run) {
  const startedAt =
    text(run?.run_started_at) ??
    text(run?.startedAt) ??
    text(run?.created_at) ??
    text(run?.createdAt)
  const endedAt = text(run?.updated_at) ?? text(run?.updatedAt)
  const conclusion = text(run?.conclusion)
  const headSha = text(run?.head_sha) ?? text(run?.headSha)
  return {
    runId: String(run?.id ?? run?.databaseId ?? ''),
    workflow: text(run?.name) ?? text(run?.workflowName),
    runNumber: Number(run?.run_number ?? run?.number) || null,
    attempt: Number(run?.run_attempt ?? run?.attempt) || null,
    title: text(run?.display_title) ?? text(run?.displayTitle),
    conclusion,
    red: conclusion !== null && RED_CONCLUSIONS.has(conclusion),
    status: text(run?.status),
    event: text(run?.event),
    headBranch: text(run?.head_branch) ?? text(run?.headBranch),
    headSha,
    createdAt: text(run?.created_at) ?? text(run?.createdAt),
    startedAt,
    endedAt,
    durationMs: conclusion ? durationMs(startedAt, endedAt) : null,
    url: text(run?.html_url) ?? text(run?.url)
  }
}

/**
 * The shard a job ran, from its display name. This repo's matrix template is
 * `tests node ${{ matrix.node }} ${{ matrix.shard.index }}/${{ matrix.shard.count }}`, so the name is
 * `tests node 24 3/8` — no parentheses — and a parser that insisted on `(3/8)` reported no shard for
 * every unit job in the fork.
 */
export function shardOfJobName(name) {
  const label = String(name ?? '')
  const worded = /\bshard\b\s*#?\s*(\d+)(?:\s*(?:\/|of)\s*(\d+))?/i.exec(label)
  const slashed = /(\d+)\s*\/\s*(\d+)\s*\)?\s*$/.exec(label)
  const match = worded ?? slashed
  if (!match) {
    return null
  }
  return { shard: Number(match[1]), total: match[2] ? Number(match[2]) : null }
}

/** The first step that did not pass, which is the one a reader needs and the run-level conclusion hides. */
export function failedStepOf(job) {
  const steps = Array.isArray(job?.steps) ? job.steps : []
  const failed = steps.find((step) => RED_STEP.has(text(step?.conclusion) ?? ''))
  return failed ? text(failed.name) : null
}

export function jobRecord(job, run = null) {
  const shard = shardOfJobName(job?.name)
  const conclusion = text(job?.conclusion)
  return {
    jobId: String(job?.id ?? ''),
    runId: String(job?.run_id ?? run?.runId ?? ''),
    workflow: run?.workflow ?? null,
    name: text(job?.name),
    conclusion,
    red: conclusion !== null && RED_CONCLUSIONS.has(conclusion),
    status: text(job?.status),
    durationMs: durationMs(text(job?.started_at), text(job?.completed_at)),
    failedStep: failedStepOf(job),
    shard: shard?.shard ?? null,
    shardTotal: shard?.total ?? null,
    attempt: Number(job?.run_attempt) || null
  }
}

/** Nearest-rank percentile: no interpolation, so every number reported is one that was observed. */
export function percentile(values, fraction) {
  const sorted = values
    .filter((value) => Number.isFinite(value))
    .sort((left, right) => left - right)
  if (sorted.length === 0) {
    return null
  }
  const rank = Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1))
  return sorted[rank]
}

const SHARD_TOKEN =
  /\s*\(?(?:shard\s*)?\d+\s*(?:\/|of)\s*\d+\)?\s*$|\s*\(\d+\)\s*$|\bshard\b[^\d]*\d+\s*$/i

/** A job's family: its name with the shard token removed, so `tests node 24 3/8` → `tests node 24`. */
export function jobFamily(job) {
  const name = String(job?.name ?? '')
  const stem = name.replace(SHARD_TOKEN, '').trim()
  const shard = job?.shard === null ? name : `${String(job.shard)}/${String(job.shardTotal ?? '?')}`
  return `${stem === '' ? name : stem} · ${shard}`
}

/**
 * Runs and jobs, counted and kept.
 *
 * Why a shard row is keyed by workflow and total: shard 3 of 5 and shard 3 of 8 are different jobs, and
 * merging them reported a failure rate for a set that never existed. Why `scope` travels with the
 * table: jobs are fetched only for red runs (each lookup is one `gh api` call), so the denominator is
 * "jobs observed on those runs", never "all jobs in the window".
 */
export function aggregateRuns({ runs = [], jobs = [], failuresLimit = 50, maxRecords = 200 } = {}) {
  const byConclusion = {}
  const byWorkflow = {}
  const byEvent = {}
  const durations = []
  const failures = []
  let redRuns = 0
  for (const run of runs) {
    bump(byConclusion, run.conclusion ?? run.status ?? 'unknown')
    bump(byEvent, run.event)
    if (run.red) {
      redRuns += 1
    }
    const workflow = (byWorkflow[run.workflow ?? '(unnamed)'] ??= {
      runs: 0,
      red: 0,
      success: 0,
      durations: []
    })
    workflow.runs += 1
    if (run.red) {
      workflow.red += 1
    }
    if (run.conclusion === 'success') {
      workflow.success += 1
    }
    if (Number.isFinite(run.durationMs)) {
      durations.push(run.durationMs)
      workflow.durations.push(run.durationMs)
    }
  }
  const byShardOfRedRuns = {}
  const failedSteps = {}
  for (const job of jobs) {
    // Why the stem: two sharded families in one workflow (node 22 and node 24, both 3/8) are
    // different jobs, and a key without it merged them into a set that never ran.
    const key = `${job.workflow ?? '(unnamed)'} · ${jobFamily(job)}`
    const shard = (byShardOfRedRuns[key] ??= { jobs: 0, red: 0, failedSteps: {} })
    shard.jobs += 1
    if (job.red) {
      shard.red += 1
    }
    if (job.red) {
      bump(failedSteps, job.failedStep)
      if (job.failedStep) {
        bump(shard.failedSteps, job.failedStep)
      }
      failures.push({
        workflow: job.workflow,
        runId: job.runId,
        job: job.name,
        shard: job.shard,
        shardTotal: job.shardTotal,
        failedStep: job.failedStep,
        durationMs: job.durationMs
      })
    }
  }
  const workflowSummary = {}
  for (const [name, workflow] of Object.entries(byWorkflow)) {
    workflowSummary[name] = {
      runs: workflow.runs,
      red: workflow.red,
      success: workflow.success,
      medianMs: percentile(workflow.durations, 0.5),
      p90Ms: percentile(workflow.durations, 0.9)
    }
  }
  return {
    totals: {
      runs: runs.length,
      redRuns,
      successRuns: byConclusion.success ?? 0,
      jobs: jobs.length,
      redJobs: jobs.filter((job) => job.red).length,
      medianMs: percentile(durations, 0.5),
      p90Ms: percentile(durations, 0.9),
      totalMs: durations.reduce((sum, value) => sum + value, 0)
    },
    byConclusion,
    byEvent,
    byWorkflow: workflowSummary,
    byShardOfRedRuns,
    /** What the shard denominator means, carried with the table rather than remembered. */
    byShardScope: 'jobs observed on the red runs the caller fetched',
    failedSteps,
    failures: failures.slice(0, failuresLimit),
    failuresTruncated: failures.length > failuresLimit,
    records: runs.slice(0, maxRecords),
    jobRecords: jobs.slice(0, maxRecords),
    recordsTruncated: runs.length > maxRecords || jobs.length > maxRecords
  }
}

/* ------------------------------------------------------------------ transitions */

/** One row per loop transition: the seven keys the spec fixes, null where the loop did not know. */
export const TRANSITION_FIELDS = ['item', 'pr', 'head', 'round', 'cause', 'cost', 'time']

function optionalInteger(value, field) {
  if (value === undefined || value === null || value === '') {
    return null
  }
  const parsed = Number(value)
  if (!Number.isInteger(parsed)) {
    throw new Error(`${field} must be an integer, got "${String(value)}"`)
  }
  return parsed
}

function isoTime(value) {
  if (value === undefined || value === null || value === '') {
    return null
  }
  const at = new Date(String(value))
  if (Number.isNaN(at.getTime())) {
    throw new Error(`--time must be an ISO timestamp, got "${String(value)}"`)
  }
  return at.toISOString()
}

/**
 * Why `time` is an argument: a caller replaying an old log must not stamp it with today's clock, and
 * the tests need a fixed instant. Why it is normalised: two rows written in different offsets have to
 * sort, and a string comparison of `+02:00` against `Z` does not.
 */
export function transitionRow(input, { now = new Date() } = {}) {
  const item = text(input?.item)
  const cause = text(input?.cause)
  if (!item) {
    throw new Error('a transition row needs --item')
  }
  if (!cause) {
    throw new Error('a transition row needs --cause')
  }
  const rawCost = input?.cost
  const trimmed = typeof rawCost === 'string' ? rawCost.trim() : rawCost
  const cost =
    trimmed === undefined || trimmed === null || trimmed === ''
      ? null
      : Number.isFinite(Number(trimmed))
        ? Number(trimmed)
        : String(trimmed)
  return {
    item,
    pr: optionalInteger(input?.pr, '--pr'),
    head: text(input?.head),
    round: optionalInteger(input?.round, '--round'),
    cause,
    cost,
    time:
      isoTime(input?.time) ?? (now instanceof Date ? now.toISOString() : isoTime(now.toString()))
  }
}

export function parseTransitionLog(source, { label = null } = {}) {
  const rows = []
  const problems = []
  const lines = String(source ?? '').split('\n')
  for (const [index, line] of lines.entries()) {
    if (line.trim() === '') {
      continue
    }
    try {
      const parsed = JSON.parse(line)
      const missing = TRANSITION_FIELDS.filter((field) => !(field in parsed))
      if (missing.length > 0) {
        problems.push(`${label ?? 'log'}:${String(index + 1)} is missing ${missing.join(', ')}`)
        continue
      }
      // Why projected: the log is the only history that cannot be backfilled, so a row is read back
      // as the seven fields the spec fixes — a later key cannot leak into a store that is published.
      rows.push(
        Object.fromEntries(TRANSITION_FIELDS.map((field) => [field, parsed[field] ?? null]))
      )
    } catch {
      problems.push(`${label ?? 'log'}:${String(index + 1)} is not JSON`)
    }
  }
  return { rows, problems }
}

export function aggregateTransitions({ rows = [], problems = [] } = {}) {
  const byCause = {}
  const byRound = {}
  const items = new Set()
  const prs = new Set()
  let cost = 0
  let costRows = 0
  let firstAt = null
  let lastAt = null
  for (const row of rows) {
    bump(byCause, text(row.cause) ?? '(uncaused)')
    bump(byRound, row.round === null ? 'none' : String(row.round))
    if (row.item) {
      items.add(row.item)
    }
    if (Number.isInteger(row.pr)) {
      prs.add(row.pr)
    }
    if (typeof row.cost === 'number') {
      cost += row.cost
      costRows += 1
    }
    const at = text(row.time)
    if (at) {
      firstAt = firstAt === null || at < firstAt ? at : firstAt
      lastAt = lastAt === null || at > lastAt ? at : lastAt
    }
  }
  return {
    problems,
    totals: {
      rows: rows.length,
      items: items.size,
      prs: prs.size,
      cost,
      costRows,
      firstAt,
      lastAt
    },
    byCause,
    byRound,
    rows
  }
}

/* ------------------------------------------------------------------ the join */

/**
 * The one join the store exists to make: a head revision's GitHub runs, gate verdicts and loop
 * transitions, side by side, so "what happened to this commit" is a lookup rather than three greps.
 * Keys are full SHAs; a short one appears only in `heads` as written by the log.
 */
/**
 * Why a prefix resolver: a transition row records whatever `--head` the loop was given (`abc1234`),
 * while runs and verdicts carry full SHAs, and without this the short key became a head of its own —
 * which inflated the joined-head count and lost the join it was there to make.
 */
function headResolver(keys) {
  return (sha) => {
    if (!sha) {
      return null
    }
    if (keys.has(sha)) {
      return sha
    }
    const matches = [...keys].filter((key) => key.startsWith(sha))
    return matches.length === 1 ? matches[0] : sha
  }
}

export function joinByHead({ runs = [], gates = [], transitions = [] } = {}) {
  const known = new Set(
    [
      ...runs.map((run) => run.headSha),
      ...(gates.unit ?? []).map((record) => record.revision),
      ...(gates.lint ?? []).map((record) => record.revision)
    ].filter(Boolean)
  )
  const resolve = headResolver(known)
  const heads = {}
  const entry = (sha) => {
    const key = resolve(sha)
    if (!key) {
      return null
    }
    return (heads[key] ??= {
      head: key,
      runs: [],
      workflows: {},
      unitVerdicts: [],
      lintVerdicts: [],
      transitions: []
    })
  }
  for (const run of runs) {
    const joined = entry(run.headSha)
    if (joined) {
      joined.runs.push(run.runId)
      bump(joined.workflows, run.workflow)
    }
  }
  for (const record of gates.unit ?? []) {
    const joined = entry(record.revision)
    if (joined) {
      joined.unitVerdicts.push({
        exitCode: record.exitCode,
        failed: record.failed,
        partial: record.partial
      })
    }
  }
  for (const record of gates.lint ?? []) {
    const joined = entry(record.revision)
    if (joined) {
      joined.lintVerdicts.push({ allPassed: record.allPassed, knownRedSteps: record.knownRedSteps })
    }
  }
  for (const row of transitions) {
    const joined = entry(row.head)
    if (joined) {
      joined.transitions.push({
        item: row.item,
        cause: row.cause,
        round: row.round,
        time: row.time
      })
    }
  }
  return { heads, headsJoined: Object.keys(heads).length }
}

/**
 * The pure half of `local/history-index.mjs`: parse each history source, lift only aggregates out of
 * it, and join them into one store.
 *
 * Why the parsing lives here: every one of these shapes is a third party's (`orca search --json`,
 * `gh run list`, `gh api .../runs/:id/jobs`, the gate caches), so they are pinned by fixtures rather
 * than by a shell-out. Nothing in this module runs a process or reads a file.
 *
 * Two rules from the spec are enforced here rather than remembered by a caller:
 * - a session record contributes aggregates and a redacted title, never a transcript snippet, and
 *   every string lifted from one passes `pty-transcript-secret-scan.mjs` first;
 * - the GitHub surface is read-only. `assertReadOnlyGh` refuses anything that is not `run list` or a
 *   GET-shaped `actions/runs` path, so a query can never write to GitHub.
 */
import { redactTranscript } from '../../config/scripts/diagnostics/terminal-transcripts/pty-transcript-secret-scan.mjs'

export const STORE_VERSION = 1

/** `gh` argv surfaces a history query may use; everything else is refused by `assertReadOnlyGh`. */
const READ_ONLY_API =
  /^\/repos\/[^/]+\/[^/]+\/(?:actions\/runs(?:\/\d+(?:\/jobs)?)?|branches\/[^/]+)(?:\?[^#]*)?$/
const WRITE_FLAGS = new Set(['-X', '--method', '--input', '--raw-field', '--json-input'])
const RUN_FIELDS = [
  'databaseId',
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

const text = (value) => (typeof value === 'string' ? value : null)

/* ------------------------------------------------------------------ redaction */

/**
 * The only way a string leaves a session record. Returns the redacted text and how many spans were
 * replaced, so the store can report that the scan ran and how much it removed.
 */
export function liftText(value) {
  if (typeof value !== 'string' || value === '') {
    return { text: null, redactions: 0 }
  }
  const { text: redacted, redacted: count } = redactTranscript(value)
  return { text: redacted, redactions: count }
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
 * One session, minus its transcript. `title` is lifted through the secret scan; `evidence` (the
 * matched transcript snippet) is never read, and `resumeCommand` is dropped because it carries an
 * execution path rather than a fact about the session.
 *
 * Why `sessionId`, `cwd` and `branch` are stored unscanned: they are this machine's own identifiers
 * rather than anything a transcript said, and the scan treats a UUID as an operator identifier — it
 * would replace the only key a drill-down has. Nothing else here is a free-text field.
 */
export function sessionRecord(hit) {
  const title = liftText(text(hit?.title))
  return {
    sessionId: text(hit?.sessionId),
    agent: text(hit?.agent),
    updatedAt: text(hit?.updatedAt),
    messages: Number(hit?.messageCount) || 0,
    cwd: text(hit?.cwd),
    branch: text(hit?.branch),
    title: title.text,
    redactions: title.redactions
  }
}

function bump(map, key, amount = 1) {
  if (key === null || key === undefined || key === '') {
    return
  }
  map[key] = (map[key] ?? 0) + amount
}

export function aggregateSessions(records, { queries = [], problems = [], maxRecords = 500 } = {}) {
  const byAgent = {}
  const byPath = {}
  const byBranch = {}
  const byDay = {}
  let redactions = 0
  let messages = 0
  const ordered = [...records].sort((left, right) =>
    String(right.updatedAt ?? '').localeCompare(String(left.updatedAt ?? ''))
  )
  for (const record of ordered) {
    redactions += record.redactions ?? 0
    messages += record.messages ?? 0
    bump(byAgent, record.agent)
    bump(byPath, record.cwd)
    bump(byBranch, record.branch)
    bump(byDay, record.updatedAt ? record.updatedAt.slice(0, 10) : null)
  }
  return {
    queries,
    problems,
    totals: { sessions: ordered.length, messages, redactions },
    byAgent,
    byPath,
    byBranch,
    byDay,
    sessions: ordered.slice(0, maxRecords),
    truncated: ordered.length > maxRecords
  }
}

/* ------------------------------------------------------------------ GitHub runs */

export function assertReadOnlyGh(args) {
  const argv = Array.isArray(args) ? args.map(String) : []
  const [surface, second] = argv
  const accepted =
    (surface === 'run' && second === 'list') ||
    (surface === 'api' && typeof second === 'string' && READ_ONLY_API.test(second))
  if (!accepted) {
    throw new Error(`refusing to run gh ${argv.join(' ')}: history queries are read-only`)
  }
  const writer = argv.find((arg) => WRITE_FLAGS.has(arg))
  if (writer) {
    throw new Error(`refusing to run gh ${argv.join(' ')}: ${writer} can write to GitHub`)
  }
  return argv
}

export function runListArgs({ repo, limit = 30, created = null }) {
  return assertReadOnlyGh([
    'run',
    'list',
    '--repo',
    repo,
    '--limit',
    String(limit),
    '--json',
    RUN_FIELDS.join(','),
    ...(created ? ['--created', created] : [])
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
  return {
    runId: String(run?.id ?? run?.databaseId ?? ''),
    workflow: text(run?.name) ?? text(run?.workflowName),
    runNumber: Number(run?.run_number ?? run?.number) || null,
    attempt: Number(run?.run_attempt ?? run?.attempt) || null,
    title: text(run?.display_title) ?? text(run?.displayTitle),
    conclusion,
    status: text(run?.status),
    event: text(run?.event),
    headBranch: text(run?.head_branch) ?? text(run?.headBranch),
    headSha: text(run?.head_sha) ?? text(run?.headSha),
    createdAt: text(run?.created_at) ?? text(run?.createdAt),
    startedAt,
    endedAt,
    durationMs: conclusion ? durationMs(startedAt, endedAt) : null,
    url: text(run?.html_url) ?? text(run?.url)
  }
}

/**
 * The shard a job ran, from its display name: `Unit tests (3/8)`, `Unit tests (shard 3 of 8)` and
 * `Unit tests (3)` all appear in this repo's workflows. A matrix job that is not sharded answers null,
 * which is how a caller tells "one job" from "shard 3 of 8".
 */
export function shardOfJobName(name) {
  const label = String(name ?? '')
  const worded = /\bshard\b\s*#?\s*(\d+)(?:\s*(?:\/|of)\s*(\d+))?/i.exec(label)
  const slashed = /\((\d+)\s*\/\s*(\d+)\)/.exec(label)
  const bare = /\((\d+)\)\s*$/.exec(label)
  const match = worded ?? slashed ?? bare
  if (!match) {
    return null
  }
  return { shard: Number(match[1]), total: match[2] ? Number(match[2]) : null }
}

/** The first step that failed, which is the one a reader needs and the run-level conclusion hides. */
export function failedStepOf(job) {
  const steps = Array.isArray(job?.steps) ? job.steps : []
  const failed = steps.find((step) => text(step?.conclusion) === 'failure')
  return failed ? text(failed.name) : null
}

export function jobRecord(job, run = null) {
  const shard = shardOfJobName(job?.name)
  return {
    jobId: String(job?.id ?? ''),
    runId: String(job?.run_id ?? run?.runId ?? ''),
    workflow: run?.workflow ?? null,
    name: text(job?.name),
    conclusion: text(job?.conclusion),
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

export function aggregateRuns({ runs = [], jobs = [], failuresLimit = 50 } = {}) {
  const byConclusion = {}
  const byWorkflow = {}
  const byEvent = {}
  const durations = []
  const failures = []
  for (const run of runs) {
    bump(byConclusion, run.conclusion ?? run.status ?? 'unknown')
    bump(byEvent, run.event)
    const workflow = (byWorkflow[run.workflow ?? '(unnamed)'] ??= {
      runs: 0,
      failed: 0,
      success: 0,
      durations: []
    })
    workflow.runs += 1
    if (run.conclusion === 'failure') {
      workflow.failed += 1
    }
    if (run.conclusion === 'success') {
      workflow.success += 1
    }
    if (Number.isFinite(run.durationMs)) {
      durations.push(run.durationMs)
      workflow.durations.push(run.durationMs)
    }
  }
  const byShard = {}
  const failedSteps = {}
  for (const job of jobs) {
    if (job.conclusion === 'failure') {
      if (job.shard !== null) {
        const shard = (byShard[String(job.shard)] ??= { jobs: 0, failed: 0, failedSteps: {} })
        shard.jobs += 1
        shard.failed += 1
        if (job.failedStep) {
          bump(shard.failedSteps, job.failedStep)
        }
      }
      bump(failedSteps, job.failedStep)
      failures.push({
        workflow: job.workflow,
        runId: job.runId,
        job: job.name,
        shard: job.shard,
        shardTotal: job.shardTotal,
        failedStep: job.failedStep,
        durationMs: job.durationMs
      })
    } else if (job.shard !== null) {
      const shard = (byShard[String(job.shard)] ??= { jobs: 0, failed: 0, failedSteps: {} })
      shard.jobs += 1
    }
  }
  const workflowSummary = {}
  for (const [name, workflow] of Object.entries(byWorkflow)) {
    workflowSummary[name] = {
      runs: workflow.runs,
      failed: workflow.failed,
      success: workflow.success,
      medianMs: percentile(workflow.durations, 0.5),
      p90Ms: percentile(workflow.durations, 0.9)
    }
  }
  return {
    totals: {
      runs: runs.length,
      jobs: jobs.length,
      failedRuns: byConclusion.failure ?? 0,
      successRuns: byConclusion.success ?? 0,
      medianMs: percentile(durations, 0.5),
      p90Ms: percentile(durations, 0.9),
      totalMs: durations.reduce((sum, value) => sum + value, 0)
    },
    byConclusion,
    byEvent,
    byWorkflow: workflowSummary,
    byShard,
    failedSteps,
    failures: failures.slice(0, failuresLimit),
    failuresTruncated: failures.length > failuresLimit
  }
}

/* ------------------------------------------------------------------ gate history */

export function unitGateRecord(verdict) {
  const counts = verdict?.counts ?? {}
  return {
    revision: text(verdict?.revision),
    clean: verdict?.clean === true,
    exitCode: Number(verdict?.exitCode ?? (verdict?.passed === false ? 1 : 0)),
    passed: Number(counts.passed) || 0,
    failed: Number(counts.failed) || 0,
    known: Number(counts.known) || 0,
    unexpected: Array.isArray(verdict?.unexpected) ? verdict.unexpected.length : 0,
    flaky: Array.isArray(verdict?.flaky) ? verdict.flaky.length : 0,
    unhandledBlocking: Array.isArray(verdict?.unhandled?.blocking)
      ? verdict.unhandled.blocking.length
      : 0,
    elapsedMs: Number(verdict?.elapsedMs) || 0,
    recordedAt: text(verdict?.recordedAt),
    partial: verdict?.filtered === true
  }
}

export function lintGateRecord(marker) {
  return {
    revision: text(marker?.revision),
    allPassed: marker?.allPassed === true,
    failed: Array.isArray(marker?.failed) ? marker.failed : [],
    steps: Array.isArray(marker?.steps) ? marker.steps.length : 0,
    recordedAt: text(marker?.recordedAt)
  }
}

/** The allowlist as history: which classes this machine tolerates, and who owns each. */
export function knownRedSummary(manifest) {
  const entries = Array.isArray(manifest?.entries) ? manifest.entries : []
  const byClass = {}
  const byOwner = {}
  let flaky = 0
  for (const entry of entries) {
    bump(byClass, text(entry?.class) ?? '(unclassified)')
    bump(byOwner, text(entry?.owner) ?? '(unowned)')
    if (entry?.flaky === true) {
      flaky += 1
    }
  }
  return {
    entries: entries.length,
    flaky,
    byClass,
    byOwner,
    unhandledErrors: Array.isArray(manifest?.unhandledErrors) ? manifest.unhandledErrors.length : 0,
    recordedAt: text(manifest?.recordedAt),
    observedRun: text(manifest?.observedRun),
    prunedSince: text(manifest?.prunedSince)
  }
}

export function aggregateGates({ unit = [], lint = [], knownRed = null } = {}) {
  const unitFailed = unit.filter((record) => record.exitCode !== 0)
  const lintFailed = lint.filter((record) => record.allPassed !== true)
  return {
    unit: {
      verdicts: unit.length,
      passed: unit.length - unitFailed.length,
      failed: unitFailed.length,
      partial: unit.filter((record) => record.partial).length,
      knownAllowlisted: unit.reduce((sum, record) => sum + record.known, 0),
      flakyReruns: unit.reduce((sum, record) => sum + record.flaky, 0),
      medianMs: percentile(
        unit.map((record) => record.elapsedMs).filter((value) => value > 0),
        0.5
      ),
      records: unit
    },
    lint: {
      verdicts: lint.length,
      passed: lint.length - lintFailed.length,
      failed: lintFailed.length,
      records: lint
    },
    knownRed
  }
}

/* ------------------------------------------------------------------ transitions */

/** One row per loop transition: the seven keys the spec fixes, null where the loop did not know. */
export const TRANSITION_FIELDS = ['item', 'pr', 'head', 'round', 'cause', 'cost', 'time']

function optionalNumber(value, field) {
  if (value === undefined || value === null || value === '') {
    return null
  }
  const parsed = Number(value)
  if (!Number.isInteger(parsed)) {
    throw new Error(`${field} must be an integer, got "${String(value)}"`)
  }
  return parsed
}

/**
 * Why `time` is an argument: a caller replaying an old log must not stamp it with today's clock, and
 * the tests need a fixed instant.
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
  const cost =
    input?.cost === undefined || input?.cost === null || input?.cost === ''
      ? null
      : Number.isFinite(Number(input.cost))
        ? Number(input.cost)
        : String(input.cost)
  return {
    item,
    pr: optionalNumber(input?.pr, '--pr'),
    head: text(input?.head),
    round: optionalNumber(input?.round, '--round'),
    cause,
    cost,
    time: text(input?.time) ?? (now instanceof Date ? now.toISOString() : String(now))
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
      rows.push(parsed)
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

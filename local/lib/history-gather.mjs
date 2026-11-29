/**
 * The shell-out half of `local/history-index.mjs`: read each source, hand the text to
 * `history-sources.mjs`, and report a source that could not be read as a problem rather than as an
 * empty history.
 *
 * Why this is separate from the CLI: every gatherer here takes its command runner as a parameter. That
 * is what makes the contract testable without a network — "no query, no session source", "a page cap
 * is marked", "`--since` filters runs by timestamp and not by calendar day" are all assertions over
 * fixtures rather than claims about a live host.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { resolvedGateCacheDir } from '../gate-verdict-cache.mjs'
import { lintVerdictRevisions, readLintVerdict } from '../gate-lint-verdict.mjs'
import {
  aggregateRuns,
  aggregateSessions,
  aggregateTransitions,
  assertReadOnlyGh,
  jobRecord,
  jobsApiPath,
  liftProblem,
  parseJobsPayload,
  parseRunsPayload,
  parseSearchEnvelope,
  parseTransitionLog,
  runListArgs,
  runRecord,
  runsApiPath,
  sessionRecord
} from './history-sources.mjs'
import {
  aggregateGates,
  knownRedSummary,
  lintGateRecord,
  unitGateRecord
} from './history-gates.mjs'

const MAX_BUFFER = 32 * 1024 * 1024
const KNOWN_RED = 'local/unit-known-red.json'
/** Both names this fork's CLI answers to: the app bundle's, and the one a cron PATH has. */
export const ORCA_CLI_NAMES = ['orca-np', 'orca']

const firstLine = (error) =>
  String(error?.stderr ?? error?.message ?? error ?? '')
    .split('\n')
    .find((line) => line.trim() !== '')
    ?.trim() ?? 'unknown error'

/**
 * The CLI to search sessions with. Why name resolution rather than `orca`: a ticker's PATH has the
 * fork's installed binary (`orca-np`) and no app bundle, so a hardcoded `orca` reads as "search is
 * unavailable" every night — or reaches a runtime that answers about someone else's sessions.
 */
export function resolveOrcaCli({ probe, env = process.env } = {}) {
  if (env.ORCA_CLI_COMMAND) {
    return env.ORCA_CLI_COMMAND
  }
  return ORCA_CLI_NAMES.find((name) => probe(name)) ?? ORCA_CLI_NAMES[0]
}

function onPath(name) {
  return (process.env.PATH ?? '')
    .split(':')
    .filter(Boolean)
    .some((dir) => existsSync(join(dir, name)))
}

export function orcaJson(command, args) {
  return execFileSync(command, args, { encoding: 'utf8', maxBuffer: MAX_BUFFER })
}

export function ghJson(args) {
  return execFileSync('gh', assertReadOnlyGh(args), { encoding: 'utf8', maxBuffer: MAX_BUFFER })
}

export function gitCommonDir(root) {
  try {
    const dir = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: root,
      encoding: 'utf8'
    }).trim()
    return dir === '' ? null : dir
  } catch {
    return null
  }
}

/**
 * Why the fields and not the object: the search contract always sends `truncated` as
 * `{candidates, snippets, query, freshness}`, so a truthiness test marked every answer as cut.
 */
export function isTruncating(truncated) {
  return Boolean(
    truncated?.candidates || truncated?.query || truncated?.freshness || truncated?.snippets > 0
  )
}

/** `null` when the caller asked for no query: "not asked" and "asked, found none" are different. */
export function gatherSessions(options, { orca = null, command = null } = {}) {
  if (options.query.length === 0) {
    return null
  }
  const cli = command ?? resolveOrcaCli({ probe: onPath })
  const run = orca ?? ((args) => orcaJson(cli, args))
  const records = []
  const problems = []
  const truncated = { pages: false, host: false }
  for (const query of options.query) {
    let cursor = null
    let pages = 0
    for (; pages < options.maxPages; pages += 1) {
      const args = [
        'search',
        query,
        '--json',
        '--limit',
        String(options.searchLimit),
        '--sort',
        'newest'
      ]
      if (options.since) {
        args.push('--since', options.since)
      }
      for (const path of options.path) {
        args.push('--path', path)
      }
      for (const agent of options.agent) {
        args.push('--agent', agent)
      }
      if (cursor) {
        args.push('--cursor', cursor)
      }
      let answer
      try {
        answer = run(args)
      } catch (error) {
        problems.push(liftProblem(`orca search "${query}": ${firstLine(error)}`))
        break
      }
      const parsed = parseSearchEnvelope(answer)
      if (parsed.problem) {
        problems.push(liftProblem(`orca search "${query}": ${parsed.problem}`))
        break
      }
      for (const hit of parsed.hits) {
        records.push(sessionRecord(hit))
      }
      if (isTruncating(parsed.truncated)) {
        truncated.host = true
      }
      if (!parsed.cursor) {
        // Why a marker: the host says more pages exist and issued no cursor, so this count is what
        // exists locally and not what exists.
        truncated.pages = truncated.pages || parsed.hasMore
        cursor = null
        break
      }
      cursor = parsed.cursor
    }
    // Why this marker: stopping at --max-pages while the host still holds pages is a partial count,
    // and a partial count that reads as a total is how a rate gets quoted wrong.
    if (cursor) {
      truncated.pages = true
    }
  }
  return aggregateSessions(records, { queries: options.query, problems, truncated })
}

/**
 * Runs, then the jobs of the red ones. `--since` is applied here as well as to the request: `gh run
 * list --created` filters one calendar day, so the flag alone answers "since 2026-11-01" with
 * 2026-11-01 only.
 */
export function gatherRuns(options, { gh = ghJson } = {}) {
  const problems = []
  // Why `>=`: a bare `--created 2026-11-01` reads as that one calendar day, so the flag alone
  // answered "since" with a single day. The timestamp filter below is the precise half.
  const created = options.since ? `>=${utcDay(options.since)}` : null
  let answer
  try {
    answer = options.api
      ? gh([
          'api',
          runsApiPath({ repo: options.repo, perPage: options.runLimit, since: options.since })
        ])
      : gh(runListArgs({ repo: options.repo, limit: options.runLimit, created }))
  } catch (error) {
    return {
      ...aggregateRuns(),
      problems: [liftProblem(`workflow runs (${options.repo}): ${firstLine(error)}`)]
    }
  }
  const parsed = parseRunsPayload(answer)
  if (parsed.problem) {
    return { ...aggregateRuns(), problems: [liftProblem(parsed.problem)] }
  }
  const sinceAt = options.since ? Date.parse(options.since) : Number.NaN
  const runs = parsed.runs
    .map(runRecord)
    .filter((run) => !Number.isFinite(sinceAt) || Date.parse(run.createdAt ?? '') >= sinceAt)
  const jobs = []
  for (const run of runs.filter((candidate) => candidate.red).slice(0, options.jobLookups)) {
    try {
      const payload = parseJobsPayload(
        gh(['api', jobsApiPath({ repo: options.repo, runId: run.runId })])
      )
      if (payload.problem) {
        problems.push(liftProblem(`run ${run.runId}: ${payload.problem}`))
        continue
      }
      for (const job of payload.jobs) {
        jobs.push(jobRecord(job, run))
      }
    } catch (error) {
      problems.push(liftProblem(`run ${run.runId} jobs: ${firstLine(error)}`))
    }
  }
  return { ...aggregateRuns({ runs, jobs }), problems }
}

/** The UTC day of an instant: slicing the string floors an offset value to the wrong date. */
export function utcDay(since) {
  return new Date(since).toISOString().slice(0, 10)
}

export function gatherGates({ root, commonDir: dir = null, allowlist = null } = {}) {
  const problems = []
  const cacheDir = resolvedGateCacheDir({ commonDir: dir, gitDir: null, root })
  const unit = []
  if (existsSync(cacheDir)) {
    for (const name of readdirSync(cacheDir)) {
      if (!name.endsWith('.json')) {
        continue
      }
      try {
        const record = unitGateRecord(JSON.parse(readFileSync(join(cacheDir, name), 'utf8')))
        // Why still pushed: `aggregateGates` counts it as unreadable, which is how a bot sees a
        // damaged cache entry instead of a quiet gap in the history.
        if (record.exitCode === null) {
          problems.push(`${name}: no exit code, so it is not a verdict`)
        }
        unit.push(record)
      } catch {
        problems.push(`${name}: not a readable verdict`)
      }
    }
  }
  const lint = []
  for (const revision of dir ? lintVerdictRevisions(dir) : []) {
    const marker = readLintVerdict(dir, revision)
    if (marker) {
      lint.push(lintGateRecord(marker))
    }
  }
  let knownRed = null
  const allowlistPath = allowlist ?? join(root, KNOWN_RED)
  if (existsSync(allowlistPath)) {
    try {
      knownRed = knownRedSummary(JSON.parse(readFileSync(allowlistPath, 'utf8')))
    } catch {
      problems.push(`${KNOWN_RED}: not readable JSON`)
    }
  } else {
    problems.push(`${KNOWN_RED}: missing, so no allowlist history was recorded`)
  }
  return {
    ...aggregateGates({
      unit: unit.sort((left, right) =>
        String(right.recordedAt ?? '').localeCompare(String(left.recordedAt ?? ''))
      ),
      lint,
      knownRed
    }),
    problems
  }
}

export function gatherTransitions({ paths = [] } = {}) {
  const rows = []
  const problems = []
  for (const path of paths) {
    if (!existsSync(path)) {
      problems.push(`${path}: no such transition log`)
      continue
    }
    const parsed = parseTransitionLog(readFileSync(path, 'utf8'), { label: path })
    rows.push(...parsed.rows)
    problems.push(...parsed.problems)
  }
  return aggregateTransitions({ rows, problems })
}

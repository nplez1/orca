#!/usr/bin/env node
/**
 * Gather this fork's history — agent sessions, GitHub runs, gate verdicts, loop transitions — join it,
 * count it, and write one queryable store. Bots diagnose from that store; nothing here diagnoses.
 *
 * Why a store and not per-bot queries: a bot that runs its own `gh`/`orca` analysis answers a slightly
 * different question every week, and two bots then disagree about the same week. Every aggregate this
 * fork reports — the touchless landing rate included — is computed here, from sources that are
 * recorded, so a number can be re-derived instead of trusted.
 *
 * Sources, and what each contributes:
 * - `orca search <query> --json` (with `--since --path --agent --limit --cursor`): sessions, counted by
 *   agent, path, branch and day. What is stored is an aggregate plus a title that has passed
 *   `pty-transcript-secret-scan.mjs`; evidence snippets are never read, so no transcript is stored.
 * - `gh run list` / `gh api …/actions/runs` (+ `/jobs`): workflow, run, job, conclusion, duration,
 *   failed step name and shard. Read-only: `assertReadOnlyGh` refuses any argv that could write.
 * - `local/gate-verdict-cache` (`.git/orca-gate`), the lint markers beside it, and
 *   `local/unit-known-red.json`: every unit and lint verdict, and which red classes this machine
 *   tolerates.
 * - `loop-step`'s JSONL event log: one row per transition, appended by `--log-transition`.
 *
 *   node local/history-index.mjs --query "flaky test" --since 2026-11-01T00:00:00Z
 *   node local/history-index.mjs --read --section runs --json
 *   node local/history-index.mjs --log-transition --file .git/orca-history/transitions.jsonl \
 *        --item 42 --pr 118 --head abc1234 --round 2 --cause gate-red --cost 12.5
 *
 * Exit: 0 gathered (or read) cleanly; 1 a source could not be read, and the store names which; 2 a
 * usage or environment problem.
 */
import { execFileSync } from 'node:child_process'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync
} from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { resolvedGateCacheDir } from './gate-verdict-cache.mjs'
import { lintVerdictRevisions, readLintVerdict } from './gate-lint-verdict.mjs'
import {
  STORE_VERSION,
  aggregateGates,
  aggregateRuns,
  aggregateSessions,
  aggregateTransitions,
  assertReadOnlyGh,
  jobRecord,
  jobsApiPath,
  knownRedSummary,
  lintGateRecord,
  parseJobsPayload,
  parseRunsPayload,
  parseSearchEnvelope,
  parseTransitionLog,
  runListArgs,
  runRecord,
  runsApiPath,
  sessionRecord,
  transitionRow,
  unitGateRecord
} from './lib/history-sources.mjs'

export const DEFAULT_REPO = 'nplez1/orca'
export const STORE_DIR = 'orca-history'
export const STORE_FILE = 'index.json'
export const TRANSITION_LOG = 'transitions.jsonl'
export const KNOWN_RED = 'local/unit-known-red.json'
export const ROOT = resolve(import.meta.dirname, '..')
export const SECTIONS = ['sessions', 'runs', 'gates', 'transitions']
const MAX_BUFFER = 32 * 1024 * 1024

export function usage() {
  return `usage: node local/history-index.mjs [options]        gather, write the store, print the summary
       node local/history-index.mjs --read [options]   query a written store; no network, no gh
       node local/history-index.mjs --log-transition   append one transition row

  --out <path>        where the store is written (default: <git-common-dir>/${STORE_DIR}/${STORE_FILE})
  --read              read the store instead of gathering
  --section <name>    print one section: ${SECTIONS.join(' | ')} (repeatable)
  --json              print JSON instead of the summary
  --query <text>      an \`orca search\` query; repeatable, and the session source is skipped without it
  --since <iso>       only sessions updated at or after this timestamp; runs created on/after its day
  --path <p>          restrict sessions to an execution-host path (repeatable)
  --agent <id>        restrict sessions to one agent (repeatable)
  --search-limit <n>  hits per search page (default 100)
  --max-pages <n>     pages per query before stopping (default 5)
  --runs <n>          workflow runs to read (default 30)
  --job-lookups <n>   failed runs whose jobs are fetched (default 10; each is one \`gh api\` call)
  --repo <owner/name> the repository to read runs from (default ${DEFAULT_REPO})
  --api               read runs through \`gh api …/actions/runs\` instead of \`gh run list\`
  --transitions <p>   a transition log to read (repeatable; default: every *.jsonl in the store dir,
                      which is only guessed when --out is not given)
  --no-sessions       skip the session source
  --no-runs           skip the GitHub source

  --log-transition    append one JSONL row: needs --file, --item and --cause
    --file <path>       the caller's log file (created if missing)
    --item <id>         the item id
    --pr <n>            the pull request number
    --head <sha>        the head revision the row is about
    --round <n>         the round the transition ended
    --cost <v>          what it cost: minutes, or a free-text cost
    --time <iso>        the instant (default: now)
`
}

const VALUE_FLAGS = new Set([
  'out',
  'section',
  'query',
  'since',
  'path',
  'agent',
  'search-limit',
  'max-pages',
  'runs',
  'job-lookups',
  'repo',
  'transitions',
  'file',
  'item',
  'pr',
  'head',
  'round',
  'cause',
  'cost',
  'time'
])
const REPEATABLE = new Set(['section', 'query', 'path', 'agent', 'transitions'])
const BOOLEAN_FLAGS = new Set([
  'read',
  'json',
  'api',
  'no-sessions',
  'no-runs',
  'log-transition',
  'help'
])

export function parseArgs(argv) {
  const options = {
    read: false,
    json: false,
    api: false,
    logTransition: false,
    help: false,
    sessions: true,
    runs: true,
    out: null,
    section: [],
    query: [],
    path: [],
    agent: [],
    transitions: [],
    since: null,
    searchLimit: 100,
    maxPages: 5,
    runLimit: 30,
    jobLookups: 10,
    repo: DEFAULT_REPO,
    file: null,
    item: null,
    pr: null,
    head: null,
    round: null,
    cause: null,
    cost: null,
    time: null
  }
  const numbers = {
    'search-limit': 'searchLimit',
    'max-pages': 'maxPages',
    runs: 'runLimit',
    'job-lookups': 'jobLookups'
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = String(argv[index])
    if (!arg.startsWith('--')) {
      throw new Error(`unexpected argument: ${arg}\n${usage()}`)
    }
    const [rawName, inline] = arg.slice(2).split('=')
    const name = rawName
    if (BOOLEAN_FLAGS.has(name)) {
      if (inline !== undefined) {
        throw new Error(`--${name} takes no value`)
      }
      if (name === 'no-sessions') {
        options.sessions = false
      } else if (name === 'no-runs') {
        options.runs = false
      } else if (name === 'log-transition') {
        options.logTransition = true
      } else {
        options[name] = true
      }
      continue
    }
    if (!VALUE_FLAGS.has(name)) {
      throw new Error(`unknown option: --${name}\n${usage()}`)
    }
    const value = inline ?? argv[index + 1]
    if (value === undefined || String(value).startsWith('--')) {
      throw new Error(`--${name} needs a value\n${usage()}`)
    }
    if (inline === undefined) {
      index += 1
    }
    if (name === 'section' && !SECTIONS.includes(String(value))) {
      throw new Error(`--section takes one of ${SECTIONS.join(', ')}, got "${String(value)}"`)
    }
    if (REPEATABLE.has(name)) {
      options[name].push(String(value))
    } else if (numbers[name]) {
      const parsed = Number(value)
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new Error(`--${name} takes a positive integer, got "${String(value)}"`)
      }
      options[numbers[name]] = parsed
    } else {
      options[name] = String(value)
    }
  }
  return options
}

/** Every source the caller asked for, and the store path, resolved against this repository. */
export function storePathFor({ commonDir, root = ROOT, out = null }) {
  if (out) {
    return resolve(out)
  }
  const base = commonDir
    ? isAbsolute(commonDir)
      ? commonDir
      : resolve(root, commonDir)
    : join(root, '.git')
  return join(base, STORE_DIR, STORE_FILE)
}

function gitText(args) {
  return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim()
}

function ghJson(args) {
  return execFileSync('gh', assertReadOnlyGh(args), { encoding: 'utf8', maxBuffer: MAX_BUFFER })
}

function orcaJson(args) {
  return execFileSync('orca', args, { encoding: 'utf8', maxBuffer: MAX_BUFFER })
}

const firstLine = (error) =>
  String(error?.stderr ?? error?.message ?? error ?? '')
    .split('\n')
    .find((line) => line.trim() !== '')
    ?.trim() ?? 'unknown error'

function commonDir() {
  try {
    const dir = gitText(['rev-parse', '--path-format=absolute', '--git-common-dir'])
    return dir === '' ? null : dir
  } catch {
    return null
  }
}

/* ------------------------------------------------------------------ gathering */

function gatherSessions(options) {
  const records = []
  const problems = []
  for (const query of options.query) {
    let cursor = null
    for (let page = 0; page < options.maxPages; page += 1) {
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
        answer = orcaJson(args)
      } catch (error) {
        problems.push(`orca search "${query}": ${firstLine(error)}`)
        break
      }
      const parsed = parseSearchEnvelope(answer)
      if (parsed.problem) {
        problems.push(`orca search "${query}": ${parsed.problem}`)
        break
      }
      for (const hit of parsed.hits) {
        records.push(sessionRecord(hit))
      }
      if (!parsed.hasMore || !parsed.cursor) {
        break
      }
      cursor = parsed.cursor
    }
  }
  return aggregateSessions(records, { queries: options.query, problems })
}

function gatherRuns(options) {
  const problems = []
  const created = options.since ? options.since.slice(0, 10) : null
  let answer
  try {
    answer = options.api
      ? ghJson([
          'api',
          runsApiPath({ repo: options.repo, perPage: options.runLimit, since: options.since })
        ])
      : ghJson(runListArgs({ repo: options.repo, limit: options.runLimit, created }))
  } catch (error) {
    return { ...aggregateRuns(), problems: [`gh run list (${options.repo}): ${firstLine(error)}`] }
  }
  const parsed = parseRunsPayload(answer)
  if (parsed.problem) {
    return { ...aggregateRuns(), problems: [parsed.problem] }
  }
  const runs = parsed.runs.map(runRecord)
  const jobs = []
  for (const run of runs
    .filter((candidate) => candidate.conclusion === 'failure')
    .slice(0, options.jobLookups)) {
    try {
      const payload = parseJobsPayload(
        ghJson(['api', jobsApiPath({ repo: options.repo, runId: run.runId })])
      )
      if (payload.problem) {
        problems.push(`run ${run.runId}: ${payload.problem}`)
        continue
      }
      for (const job of payload.jobs) {
        jobs.push(jobRecord(job, run))
      }
    } catch (error) {
      problems.push(`run ${run.runId} jobs: ${firstLine(error)}`)
    }
  }
  return { ...aggregateRuns({ runs, jobs }), problems }
}

export function gatherGates({ root = ROOT, commonDir: dir = null, allowlist = null } = {}) {
  const problems = []
  const cacheDir = resolvedGateCacheDir({ commonDir: dir, gitDir: null, root })
  const unit = []
  if (existsSync(cacheDir)) {
    for (const name of readdirSync(cacheDir)) {
      if (!name.endsWith('.json')) {
        continue
      }
      try {
        unit.push(unitGateRecord(JSON.parse(readFileSync(join(cacheDir, name), 'utf8'))))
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

/** The log files the store reads by default: every `*.jsonl` beside it. */
export function defaultTransitionLogs(storePath) {
  const dir = dirname(storePath)
  if (!existsSync(dir)) {
    return []
  }
  return readdirSync(dir)
    .filter((name) => name.endsWith('.jsonl'))
    .map((name) => join(dir, name))
    .sort()
}

export function buildStore({ sessions, runs, gates, transitions, generatedAt, problems = [] }) {
  return {
    version: STORE_VERSION,
    generatedAt,
    sources: {
      sessions: { present: Boolean(sessions), problems: sessions?.problems ?? [] },
      runs: { present: Boolean(runs), problems: runs?.problems ?? [] },
      gates: { present: Boolean(gates), problems: gates?.problems ?? [] },
      transitions: { present: Boolean(transitions), problems: transitions?.problems ?? [] }
    },
    sessions,
    runs,
    gates,
    transitions,
    problems
  }
}

/* ------------------------------------------------------------------ reporting */

const formatMs = (value) =>
  value === null || value === undefined ? 'n/a' : `${(value / 1000).toFixed(0)}s`

function topEntries(map, limit = 5) {
  return Object.entries(map ?? {})
    .sort((left, right) => right[1] - left[1])
    .slice(0, limit)
    .map(([key, value]) => `${key}=${String(value)}`)
    .join(' ')
}

export function formatSummary(store, sections = SECTIONS) {
  const lines = [`history-index ${store.version} @ ${store.generatedAt} — ${SECTIONS.join(', ')}`]
  if (sections.includes('sessions') && store.sessions) {
    const sessions = store.sessions
    const scope =
      sessions.queries.length > 0
        ? `queries: ${sessions.queries.join(', ')}`
        : 'no --query given, source skipped'
    lines.push(
      `  sessions: ${String(sessions.totals.sessions)} session(s), ${String(sessions.totals.messages)} message(s), ${String(sessions.totals.redactions)} span(s) scrubbed — ${scope}`
    )
    lines.push(`    agents: ${topEntries(sessions.byAgent) || 'none'}`)
    lines.push(`    branches: ${topEntries(sessions.byBranch) || 'none'}`)
  }
  if (sections.includes('runs') && store.runs) {
    const runs = store.runs
    lines.push(
      `  runs: ${String(runs.totals.runs)} run(s), ${String(runs.totals.successRuns)} green, ${String(runs.totals.failedRuns)} red, median ${formatMs(runs.totals.medianMs)}, p90 ${formatMs(runs.totals.p90Ms)}`
    )
    lines.push(
      `    workflows: ${topEntries(Object.fromEntries(Object.entries(runs.byWorkflow).map(([name, row]) => [name, row.runs]))) || 'none'}`
    )
    if (Object.keys(runs.byShard).length > 0) {
      lines.push(
        `    shards: ${Object.entries(runs.byShard)
          .sort((left, right) => Number(left[0]) - Number(right[0]))
          .map(([shard, row]) => `${shard}:${String(row.failed)}/${String(row.jobs)} red`)
          .join(' ')}`
      )
    }
    lines.push(`    failed steps: ${topEntries(runs.failedSteps) || 'none'}`)
  }
  if (sections.includes('gates') && store.gates) {
    const gates = store.gates
    lines.push(
      `  gates: ${String(gates.unit.verdicts)} unit verdict(s) (${String(gates.unit.failed)} red, ${String(gates.unit.partial)} partial, median ${formatMs(gates.unit.medianMs)}), ${String(gates.lint.verdicts)} lint marker(s) (${String(gates.lint.failed)} red)`
    )
    if (gates.knownRed) {
      lines.push(
        `    known-red: ${String(gates.knownRed.entries)} entr(ies), ${String(gates.knownRed.flaky)} flaky — ${topEntries(gates.knownRed.byClass, 3) || 'none'}`
      )
    }
  }
  if (sections.includes('transitions') && store.transitions) {
    const transitions = store.transitions
    lines.push(
      `  transitions: ${String(transitions.totals.rows)} row(s) over ${String(transitions.totals.items)} item(s) and ${String(transitions.totals.prs)} PR(s), cost ${String(transitions.totals.cost)}${transitions.totals.firstAt ? ` — ${transitions.totals.firstAt} .. ${String(transitions.totals.lastAt)}` : ''}`
    )
    lines.push(`    causes: ${topEntries(transitions.byCause) || 'none'}`)
  }
  const problems = [
    ...(store.sessions?.problems ?? []),
    ...(store.runs?.problems ?? []),
    ...(store.gates?.problems ?? []),
    ...(store.transitions?.problems ?? [])
  ]
  if (problems.length > 0) {
    lines.push(`  problems: ${String(problems.length)}`)
    for (const problem of problems.slice(0, 10)) {
      lines.push(`    ${problem}`)
    }
  }
  return lines.join('\n')
}

export function appendTransition({ file, input, now = new Date() }) {
  if (!file) {
    throw new Error(
      '--log-transition needs --file: the log belongs to the caller, not to this script'
    )
  }
  const row = transitionRow(input, { now })
  const path = resolve(file)
  mkdirSync(dirname(path), { recursive: true })
  appendFileSync(path, `${JSON.stringify(row)}\n`)
  return { row, path }
}

function gather(options) {
  const dir = commonDir()
  const storePath = storePathFor({ commonDir: dir, out: options.out })
  const sessions = options.sessions ? gatherSessions(options) : null
  const runs = options.runs ? gatherRuns(options) : null
  const gates = gatherGates({ commonDir: dir })
  // Why not glob beside an --out path: that directory is the caller's, and a stray log there is not
  // this fork's history. Only the default store dir is the log's home.
  const logs =
    options.transitions.length > 0
      ? options.transitions
      : options.out
        ? []
        : defaultTransitionLogs(storePath)
  const transitions = gatherTransitions({ paths: logs })
  const store = buildStore({
    sessions,
    runs,
    gates,
    transitions,
    generatedAt: new Date().toISOString()
  })
  mkdirSync(dirname(storePath), { recursive: true })
  writeFileSync(storePath, `${JSON.stringify(store, null, 2)}\n`)
  return { store, storePath }
}

function runLogTransition(options) {
  const { row, path } = appendTransition({
    file: options.file,
    input: {
      item: options.item,
      pr: options.pr,
      head: options.head,
      round: options.round,
      cause: options.cause,
      cost: options.cost,
      time: options.time
    }
  })
  console.log(`${path} <- ${JSON.stringify(row)}`)
  return 0
}

function main() {
  let options
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error(String(error.message))
    return 2
  }
  if (options.help) {
    process.stdout.write(usage())
    return 0
  }
  try {
    if (options.logTransition) {
      return runLogTransition(options)
    }
    if (options.read) {
      const path = storePathFor({ commonDir: commonDir(), out: options.out })
      if (!existsSync(path)) {
        console.error(`history-index: no store at ${path}; run without --read to gather one`)
        return 2
      }
      const store = JSON.parse(readFileSync(path, 'utf8'))
      const sections = options.section.length > 0 ? options.section : SECTIONS
      console.log(
        options.json
          ? JSON.stringify(pick(store, sections), null, 2)
          : formatSummary(store, sections)
      )
      return 0
    }
    const { store, storePath } = gather(options)
    const sections = options.section.length > 0 ? options.section : SECTIONS
    console.log(
      options.json ? JSON.stringify(pick(store, sections), null, 2) : formatSummary(store, sections)
    )
    const problems = Object.values(store.sources).reduce(
      (sum, source) => sum + source.problems.length,
      0
    )
    if (problems > 0) {
      console.error(
        `history-index: ${String(problems)} source problem(s); the store at ${storePath} names each one`
      )
      return 1
    }
    return 0
  } catch (error) {
    console.error(`history-index: cannot tell — ${firstLine(error)}`)
    return 2
  }
}

function pick(store, sections) {
  const picked = { version: store.version, generatedAt: store.generatedAt, sources: store.sources }
  for (const section of sections) {
    picked[section] = store[section]
  }
  return picked
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exit(main())
}

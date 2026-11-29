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
 * Sources (reading in `lib/history-gather.mjs`, shapes in `lib/history-sources.mjs`):
 * - `orca search <query> --json` with `--since --path --agent --limit --cursor`: sessions counted by
 *   agent, path, branch and day, deduped across queries. Nothing a session *said* is stored; the
 *   identifiers that are stored pass `pty-transcript-secret-scan.mjs` first.
 * - `gh run list` / `gh api …/actions/runs` (+ `/jobs`): workflow, run, job, conclusion, duration,
 *   failed step name and shard, and the run records themselves so the store can join on head.
 * - `.git/orca-gate` (via `gate-verdict-cache.mjs`), the lint markers beside it, and
 *   `local/unit-known-red.json`: every unit and lint verdict, and the red classes this machine
 *   tolerates.
 * - `loop-step`'s JSONL event log: one row per transition, appended by `--log-transition`.
 *
 * Read-only toward GitHub: every `gh` argv passes `assertReadOnlyGh`, and `--read` never runs `gh`.
 *
 *   node local/history-index.mjs --query "flaky test" --since 2026-11-01T00:00:00Z
 *   node local/history-index.mjs --read --section runs --json
 *   node local/history-index.mjs --log-transition --file .git/orca-history/transitions.jsonl \
 *        --item 42 --pr 118 --head abc1234 --round 2 --cause gate-red --cost 12.5
 *
 * Exit: 0 gathered (or read) cleanly; 1 a source could not be read, and the store names which; 2 a
 * usage or environment problem.
 */
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync
} from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import {
  gatherGates,
  gatherRuns,
  gatherSessions,
  gatherTransitions,
  gitCommonDir
} from './lib/history-gather.mjs'
import { STORE_VERSION, joinByHead, transitionRow } from './lib/history-sources.mjs'

export const DEFAULT_REPO = 'nplez1/orca'
export const STORE_DIR = 'orca-history'
export const STORE_FILE = 'index.json'
export const TRANSITION_LOG = 'transitions.jsonl'
export const ROOT = resolve(import.meta.dirname, '..')
export const SECTIONS = ['sessions', 'runs', 'gates', 'transitions', 'joins']

export function usage() {
  return `usage: node local/history-index.mjs [options]        gather, write the store, print the summary
       node local/history-index.mjs --read [options]   query a written store; no network, no gh
       node local/history-index.mjs --log-transition   append one transition row

  --out <path>        where the store is written (default: <git-common-dir>/${STORE_DIR}/${STORE_FILE})
  --read              read the store instead of gathering
  --section <name>    print one section: ${SECTIONS.join(' | ')} (repeatable)
  --json              print JSON instead of the summary
  --query <text>      an \`orca search\` query; repeatable, and the session source is skipped without it
  --since <iso>       only sessions updated at or after this timestamp; runs created at or after it
  --path <p>          restrict sessions to an execution-host path (repeatable)
  --agent <id>        restrict sessions to one agent (repeatable)
  --search-limit <n>  hits per search page (default 100)
  --max-pages <n>     pages per query before stopping (default 5)
  --runs <n>          workflow runs to read (default 30)
  --job-lookups <n>   red runs whose jobs are fetched (default 10; each is one \`gh api\` call)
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

/** An ISO 8601 instant with a zone, which is what the search and the runs API both take. */
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/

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
const NUMBER_FLAGS = {
  'search-limit': 'searchLimit',
  'max-pages': 'maxPages',
  runs: 'runLimit',
  'job-lookups': 'jobLookups'
}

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
  for (let index = 0; index < argv.length; index += 1) {
    const arg = String(argv[index])
    if (!arg.startsWith('--')) {
      throw new Error(`unexpected argument: ${arg}\n${usage()}`)
    }
    // Why the first `=` only: `--cause=a=b` is one value, and splitting on every `=` stored `a` in a
    // log that cannot be backfilled.
    const equals = arg.indexOf('=')
    const name = equals === -1 ? arg.slice(2) : arg.slice(2, equals)
    if (BOOLEAN_FLAGS.has(name)) {
      if (equals !== -1) {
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
    const value = equals === -1 ? argv[index + 1] : arg.slice(equals + 1)
    if (value === undefined || String(value).startsWith('--')) {
      throw new Error(`--${name} needs a value\n${usage()}`)
    }
    if (equals === -1) {
      index += 1
    }
    if (name === 'section' && !SECTIONS.includes(String(value))) {
      throw new Error(`--section takes one of ${SECTIONS.join(', ')}, got "${String(value)}"`)
    }
    if (name === 'since') {
      // Why strict: Date.parse accepts "Nov 20, 2026", and `--created` would then receive `>=Nov 20, 20`.
      if (!ISO_INSTANT.test(String(value))) {
        throw new Error(
          `--since takes an ISO 8601 timestamp with an offset, got "${String(value)}"`
        )
      }
    }
    if (REPEATABLE.has(name)) {
      options[name].push(String(value))
    } else if (NUMBER_FLAGS[name]) {
      const parsed = Number(value)
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new Error(`--${name} takes a positive integer, got "${String(value)}"`)
      }
      options[NUMBER_FLAGS[name]] = parsed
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

export function buildStore({ sessions, runs, gates, transitions, generatedAt, skipped = {} }) {
  const source = (value, extra = {}) => ({
    present: Boolean(value),
    problems: value?.problems ?? [],
    ...extra
  })
  return {
    version: STORE_VERSION,
    generatedAt,
    sources: {
      // Why the caller's reason: "--no-sessions" and "no --query given" are different gaps, and a bot
      // reading the first as the second asks for a query it already had.
      sessions: source(
        sessions,
        sessions ? {} : { skipped: skipped.sessions ?? 'no --query given' }
      ),
      runs: source(runs, runs ? {} : { skipped: skipped.runs ?? '--no-runs' }),
      gates: source(gates),
      transitions: source(transitions)
    },
    sessions,
    runs,
    gates,
    transitions,
    joins: joinByHead({
      runs: runs?.records ?? [],
      gates: { unit: gates?.unit?.records ?? [], lint: gates?.lint?.records ?? [] },
      transitions: transitions?.rows ?? []
    })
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

function sessionsLines(store) {
  if (!store.sessions) {
    return ['  sessions: skipped — no --query given']
  }
  const sessions = store.sessions
  const cut = [
    sessions.truncated.pages ? 'page cap hit' : null,
    sessions.truncated.host ? 'host truncated' : null
  ].filter(Boolean)
  return [
    `  sessions: ${String(sessions.totals.sessions)} session(s), ${String(sessions.totals.messages)} message(s), ${String(sessions.totals.redactions)} span(s) scrubbed${cut.length > 0 ? ` (${cut.join(', ')})` : ''}`,
    `    agents: ${topEntries(sessions.byAgent) || 'none'}`,
    `    branches: ${topEntries(sessions.byBranch) || 'none'}`
  ]
}

function runsLines(store) {
  if (!store.runs) {
    return ['  runs: skipped — --no-runs']
  }
  const runs = store.runs
  const workflows = Object.fromEntries(
    Object.entries(runs.byWorkflow).map(([name, row]) => [
      `${name}(${String(row.red)}red)`,
      row.runs
    ])
  )
  const shards = Object.entries(runs.byShardOfRedRuns)
  return [
    `  runs: ${String(runs.totals.runs)} run(s), ${String(runs.totals.successRuns)} green, ${String(runs.totals.redRuns)} red, median ${formatMs(runs.totals.medianMs)}, p90 ${formatMs(runs.totals.p90Ms)}`,
    `    workflows: ${topEntries(workflows) || 'none'}`,
    ...(shards.length > 0
      ? [
          `    red shards (${runs.byShardScope}): ${shards.map(([key, row]) => `${key}:${String(row.red)}/${String(row.jobs)} red`).join(' ')}`
        ]
      : []),
    `    failed steps: ${topEntries(runs.failedSteps) || 'none'}`
  ]
}

function gateLines(store) {
  if (!store.gates) {
    return ['  gates: not gathered']
  }
  const gates = store.gates
  const unit = gates.unit
  const lint = gates.lint
  const count = (value) => String(value ?? 0)
  return [
    `  gates: ${count(unit.verdicts)} unit verdict(s) (${count(unit.failed)} red, ${count(unit.partial)} partial, ${count(unit.unreadable)} unreadable, median ${formatMs(unit.medianMs)}), ${count(lint.verdicts)} lint marker(s) (${count(lint.knownRedSteps)} tolerated step(s))`,
    ...(gates.knownRed
      ? [
          `    known-red: ${String(gates.knownRed.entries)} entr(ies), ${String(gates.knownRed.flaky)} flaky — ${topEntries(gates.knownRed.byClass, 3) || 'none'}`
        ]
      : [])
  ]
}

function transitionLines(store) {
  if (!store.transitions) {
    return ['  transitions: not gathered']
  }
  const transitions = store.transitions
  return [
    `  transitions: ${String(transitions.totals.rows)} row(s) over ${String(transitions.totals.items)} item(s) and ${String(transitions.totals.prs)} PR(s), cost ${String(transitions.totals.cost)}${transitions.totals.firstAt ? ` — ${transitions.totals.firstAt} .. ${String(transitions.totals.lastAt)}` : ''}`,
    `    causes: ${topEntries(transitions.byCause) || 'none'}`
  ]
}

export function formatSummary(store, sections = SECTIONS) {
  const lines = [`history-index ${store.version} @ ${store.generatedAt}`]
  if (sections.includes('sessions')) {
    lines.push(...sessionsLines(store))
  }
  if (sections.includes('runs')) {
    lines.push(...runsLines(store))
  }
  if (sections.includes('gates')) {
    lines.push(...gateLines(store))
  }
  if (sections.includes('transitions')) {
    lines.push(...transitionLines(store))
  }
  if (sections.includes('joins') && store.joins) {
    lines.push(`  joins: ${String(store.joins.headsJoined)} head revision(s) with history`)
  }
  const problems = Object.values(store.sources).flatMap((source) => source.problems)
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

/** Write the store atomically: a reader never sees half a document. */
export function writeStore(path, store) {
  mkdirSync(dirname(path), { recursive: true })
  const temporary = `${path}.${String(process.pid)}.tmp`
  writeFileSync(temporary, `${JSON.stringify(store, null, 2)}\n`)
  renameSync(temporary, path)
  return path
}

export function gather(options, deps = {}) {
  const dir = gitCommonDir(ROOT)
  const storePath = storePathFor({ commonDir: dir, out: options.out })
  const sessions = options.sessions ? gatherSessions(options, deps) : null
  const runs = options.runs ? gatherRuns(options, deps) : null
  const gates = gatherGates({ root: ROOT, commonDir: dir })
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
    skipped: {
      sessions: options.sessions ? 'no --query given' : '--no-sessions',
      runs: options.runs ? null : '--no-runs'
    },
    generatedAt: new Date().toISOString()
  })
  writeStore(storePath, store)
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

export function pick(store, sections) {
  const picked = { version: store.version, generatedAt: store.generatedAt, sources: store.sources }
  for (const section of sections) {
    picked[section] = store[section]
  }
  return picked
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
    const sections = options.section.length > 0 ? options.section : SECTIONS
    if (options.read) {
      const path = storePathFor({ commonDir: gitCommonDir(ROOT), out: options.out })
      if (!existsSync(path)) {
        console.error(`history-index: no store at ${path}; run without --read to gather one`)
        return 2
      }
      const store = JSON.parse(readFileSync(path, 'utf8'))
      console.log(
        options.json
          ? JSON.stringify(pick(store, sections), null, 2)
          : formatSummary(store, sections)
      )
      return 0
    }
    const { store, storePath } = gather(options)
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
    const first = String(error?.message ?? error).split('\n')[0]
    console.error(`history-index: cannot tell — ${first}`)
    return 2
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exit(main())
}

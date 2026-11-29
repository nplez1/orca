// What the loop reads, and how it reads it (bot-system-spec.md §4 inputs, §6's artifact).
//
// Split out of `local/loop-step.mjs` for one reason: the readers are a contract with three producers
// (the board, the gate scripts, and the loop's own markers), and a contract is easier to hold to when it
// is not tangled with the argv it eventually builds. Everything here is either a tolerant parser or a
// pure projection of recorded state — nothing dispatches, mails, or shells out except the two gate
// readers, which are the existing boundaries' own functions rather than a second opinion about them.
//
// Marker contract, all under one git dir so it travels with the repository's worktrees:
//
//   <common>/orca-loop/events.jsonl             §12: one row per transition; the cap counters' source
//   <common>/orca-loop/hold.json                { held, why, at } — the global hold, Hermes's to set
//   <common>/orca-loop/merge-hold.json          { held, why, at } — base-health's merge hold
//   <common>/orca-loop/review/<head12>.json     §6's verdict artifact, written by storeVerdictAnswer
//   <common>/orca-loop/base-repro/<head12>.json { verdict: reproduces | does-not | flaky | could-not-run }
//   <common>/orca-loop/merge/<pr>.json          { state: in-flight | merged } — merge-if-ready's
//   <common>/orca-loop/base-health.json         { red: true, identities[], at } — base-health's

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { lintVerdictProblem, unitVerdictProblem } from '../gate-verdict-cache.mjs'
import { markerPath, readJson, unwrapCliResult } from './marker-files.mjs'
import { parseVerdict } from '../review-packets/verdict.mjs'
import { coveredDelta, verdictCovers } from './stop-causes.mjs'

/** §9's guarded paths: a diff touching one of these forces `pr-only`, whatever the label said. */
export const GUARDED_PATHS = [
  'local/',
  '.github/workflows/',
  'config/',
  'AGENTS.md',
  'local/unit-known-red.json',
  'local/pr-body-claims.mjs'
]

// -------------------------------------------------------------------- the board

/** `orca bot item list --json`, tolerated: a page this does not understand is a page, not a crash. */
export function parseItemList(text) {
  const parsed = unwrapCliResult(JSON.parse(text))
  return {
    botName: parsed?.botName ?? null,
    items: Array.isArray(parsed?.items) ? parsed.items : [],
    nextCursor: typeof parsed?.nextCursor === 'string' ? parsed.nextCursor : null
  }
}

/** `orca orchestration worker-show --json`: the facts a stall check needs, and whether it is parked. */
export function parseWorkerShow(text) {
  const parsed = unwrapCliResult(JSON.parse(text))
  return {
    dispatchId: parsed?.dispatch?.id ?? parsed?.worker?.dispatchId ?? null,
    status: parsed?.dispatch?.status ?? null,
    state: parsed?.worker?.state ?? null,
    liveness: parsed?.projection?.liveness?.verdict ?? null,
    lastObservedAt: parsed?.projection?.evidence?.lastObservedAt ?? null,
    /** A worker parked on a prompt only a human can answer is healthy, never a stall (worker-show). */
    waiting: Boolean(parsed?.observation?.agentWait)
  }
}

/** `gh pr checks --json state`: one word, from the checks' own words. */
export function ciState(checks) {
  const states = (Array.isArray(checks) ? checks : []).map((check) =>
    String(check?.state ?? check?.conclusion ?? '').toUpperCase()
  )
  if (states.some((state) => state === 'FAILURE' || state === 'ERROR' || state === 'TIMED_OUT')) {
    return 'red'
  }
  if (states.length === 0) {
    return 'pending'
  }
  if (
    states.some((state) => state === 'PENDING' || state === 'IN_PROGRESS' || state === 'QUEUED')
  ) {
    return 'pending'
  }
  return 'green'
}

/** The PR a chain of links points at, newest link first. */
export function pullRequestOf(links) {
  for (const link of (Array.isArray(links) ? links : []).toReversed()) {
    if (link?.pr?.shown && (link.kind === 'pr' || link.kind === 'dispatch')) {
      return link.pr
    }
  }
  return null
}

/** A closure the host's issue cache already read is the only issue state the board carries. */
export function issueStateOf(links) {
  const closed = (Array.isArray(links) ? links : []).some(
    (link) => link?.kind === 'url' && link.issue?.state === 'closed'
  )
  return closed ? 'closed' : 'open'
}

// -------------------------------------------------------------------- the disposition

/**
 * §5: the disposition is an enum written in `doneMeans` before work starts. It is never defaulted — a
 * missing or unparseable value refuses the merge — so anything unrecognised parses to null.
 */
export function parseDisposition(doneMeans) {
  const first = String(doneMeans ?? '')
    .split('\n')[0]
    .trim()
  const match = /^(?:disposition:\s*)?(auto|pr-only)\b/i.exec(first)
  return match ? match[1].toLowerCase() : null
}

export function guardedFiles(files) {
  return (Array.isArray(files) ? files : []).filter((file) =>
    GUARDED_PATHS.some((guard) => (guard.endsWith('/') ? file.startsWith(guard) : file === guard))
  )
}

/** The disposition the loop works under, and why when the diff overrode it (§9 `guarded-paths`). */
export function dispositionFor({ doneMeans, changedFiles = [] }) {
  const declared = parseDisposition(doneMeans)
  const guarded = guardedFiles(changedFiles)
  if (guarded.length > 0) {
    return { disposition: 'pr-only', declared, forced: true, guarded }
  }
  return { disposition: declared, declared, forced: false, guarded }
}

// -------------------------------------------------------------------- the records

export function readEventLog(path) {
  if (!existsSync(path)) {
    return []
  }
  const rows = []
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (!line.trim()) {
      continue
    }
    try {
      rows.push(JSON.parse(line))
    } catch {
      // A torn last line is a tick that died mid-write; it is not a reason to lose the log.
    }
  }
  return rows
}

export function appendEvent(path, row) {
  mkdirSync(join(path, '..'), { recursive: true })
  appendFileSync(path, `${JSON.stringify(row)}\n`)
}

/**
 * §10's cap counters for one item, counted from the log rather than stored anywhere else — the log is the
 * only record that exists before the loop has run once, which is why §12 warns it cannot be backfilled.
 * `reviewRounds` is not here: the reviewer counts its own rounds into the artifact.
 */
export function countCaps(events, number, now = Date.now()) {
  const rows = (Array.isArray(events) ? events : []).filter((row) => row?.item === number)
  const dayStart = now - (now % 86_400_000)
  return {
    gateAttempts: rows.filter((row) => row.row === 'gates-fail-fixable').length,
    workerTurns: rows.filter((row) => row.act === 'dispatch' || row.act === 'fix').length,
    workerStarts: rows.filter(
      (row) => row.act === 'dispatch' && Date.parse(row.at ?? '') >= dayStart
    ).length
  }
}

export { markerPath, readHold, readJson, unwrapCliResult } from './marker-files.mjs'

export function reviewArtifactPath(dir, head) {
  return markerPath(dir, 'review', `${String(head).slice(0, 12)}.json`)
}

/** §6's artifact, or null. Unreadable is null: a corrupt artifact is a missing verdict, not a clean one. */
export function readVerdictArtifact(dir, head) {
  if (!head) {
    return null
  }
  const parsed = readJson(reviewArtifactPath(dir, head))
  return parsed && Array.isArray(parsed.findings) ? parsed : null
}

/**
 * §6: "a script parses it and stores it by SHA beside the gate markers". The reviewer's answer is the
 * input, `review-packets/verdict.mjs` is the parser, and this is the store — no second verdict dialect.
 */
export function storeVerdictAnswer({ dir, head, answer, rounds, now = new Date() }) {
  const parsed = parseVerdict(answer)
  if (!parsed.ok) {
    return { ok: false, problem: parsed.problem }
  }
  const artifact = {
    head,
    rounds: rounds ?? 1,
    findings: parsed.verdict.findings.map((finding) => ({
      severity: finding.severity,
      file: finding.file ?? null,
      resolved: finding.resolved === true,
      title: finding.title ?? null
    })),
    coveredHeads: [],
    recordedAt: now.toISOString()
  }
  const path = reviewArtifactPath(dir, head)
  mkdirSync(join(dir, 'review'), { recursive: true })
  writeFileSync(path, `${JSON.stringify(artifact, null, 2)}\n`)
  return { ok: true, artifact, path, warning: parsed.warning }
}

/** The gate markers, read the way both boundaries read them: green means "no problem reported". */
export function readGateMarkers({ commonDir, cacheDir, allowlistPath, head }) {
  const lint = lintVerdictProblem({ commonDir, revision: head })
  const unit = unitVerdictProblem({ cacheDir, revision: head, allowlistPath })
  const lintMarker = readJson(join(commonDir, 'orca-lint', `${head.slice(0, 12)}.json`))
  return {
    verdict: lint === null && unit === null ? 'pass' : 'fail',
    unit: unit ? 'fail' : 'pass',
    lint: lint ? 'fail' : 'pass',
    failing: (lintMarker?.failed ?? []).map(String),
    problem: [unit, lint].filter(Boolean).join('; ') || null
  }
}

/**
 * The loop's stage, derived rather than stored: an item carries only its status, and §6 puts the rest in
 * markers keyed by SHA. The order is newest-happened-wins.
 */
export function stageOf({ item, artifact, gates, pr, merge }) {
  if (item?.status === 'done' || item?.status === 'canceled') {
    return 'merged'
  }
  if (pr?.state === 'merged' || merge?.state === 'merged') {
    return 'merged'
  }
  if (merge?.state === 'in-flight') {
    return 'merging'
  }
  if (pr) {
    return 'pr-open'
  }
  if (gates) {
    return 'gates'
  }
  if (artifact) {
    return 'review'
  }
  if ((item?.links ?? []).some((link) => link?.kind === 'dispatch')) {
    return 'fix'
  }
  return 'planned'
}

/** Whether the artifact still speaks for this head: written against it, or against a covered delta. */
export function artifactCovers(artifact, head, changedFiles) {
  if (!artifact || !head) {
    return false
  }
  return verdictCovers(artifact, head.sha) || coveredDelta(artifact, changedFiles)
}

/** One item's state: exactly the record `nextAction` reads, and nothing the board does not hold. */
export function buildState({
  item,
  stage,
  head = null,
  artifact = null,
  gates = null,
  caps = {},
  disposition = null,
  hold = false,
  mergeHold = false,
  issue = 'open',
  ci = null,
  ciFailing = [],
  base = { moved: false, conflict: false, conflictCount: 0 },
  worker = null,
  reviewer = { failures: 0 },
  answer = null,
  merged = false,
  baseRed = false,
  changedFiles = []
}) {
  return {
    status: item?.status ?? 'planned',
    stage,
    head,
    verdict: artifact
      ? {
          ...artifact,
          rounds: artifact.rounds ?? 1,
          covered: artifactCovers(artifact, head, changedFiles)
        }
      : null,
    gates,
    caps,
    disposition,
    claim: { taken: stage !== 'planned' },
    ci,
    ciFailing,
    base,
    worker,
    reviewer,
    issue,
    answer,
    hold: hold || mergeHold,
    merged,
    baseRed,
    doneMeans: item?.doneMeans ?? null,
    changedFiles
  }
}

// What the loop reads, and how it reads it (bot-system-spec.md §4 inputs, §6's artifact).
//
// Split out of `local/loop-step.mjs` for one reason: the readers are a contract with three producers
// (the board, the gate scripts, and the loop's own markers), and a contract is easier to hold to when it
// is not tangled with the argv it eventually builds. Everything here is a tolerant parser or a pure
// projection of recorded state; the gate readers are the existing boundaries' own functions rather than a
// second opinion about them.
//
// Marker contract, all under one git dir so it travels with the repository's worktrees:
//
//   <common>/orca-loop/events.jsonl          §12: one row per transition; the cap counters' source
//   <common>/orca-loop/head/<item>.json      { head, cheapChecks, failing[], at } — storeHeadReport
//   <common>/orca-loop/review/<head12>.json  §6's artifact, written by storeVerdictAnswer; the merge gate
//                                            reads its own store, <common>/orca-review-verdicts

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync
} from 'node:fs'
import { join } from 'node:path'
import { lintVerdictProblem, unitVerdictProblem } from '../gate-verdict-cache.mjs'
import { readArtifact } from '../review-verdict-artifact.mjs'
import { parseVerdict } from '../review-packets/verdict.mjs'
import { storedStatus } from './bot-status-mail.mjs'
import { markerPath, readJson, unwrapCliResult } from './marker-files.mjs'
import { coveredDelta, openFindings, verdictCovers } from './stop-causes.mjs'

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

/**
 * `orca bot item list --json`, tolerated: a page this does not understand is a page, not a crash — but a
 * page with no `items` at all is a refusal wearing a success, so it throws. Statuses arrive in the CLI's
 * spelling (`in_progress`) and are stored back to the item's own (`working`) here, once.
 */
export function parseItemList(text) {
  const parsed = unwrapCliResult(JSON.parse(text))
  if (parsed && parsed.items !== undefined && !Array.isArray(parsed.items)) {
    throw new Error('the board answered with an items field that is not a list')
  }
  const items = Array.isArray(parsed?.items)
    ? parsed.items.map((item) => ({ ...item, status: storedStatus(item?.status) }))
    : []
  return {
    botName: parsed?.botName ?? null,
    items,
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
    /**
     * The host's own vocabulary is `live | exited | unverifiable` (`FleetLiveness`); there is no `dead`
     * verdict, so death is read from the record and the exit, never from a word Orca does not use.
     */
    liveness: parsed?.projection?.liveness?.verdict ?? null,
    lastObservedAt: parsed?.projection?.evidence?.lastObservedAt ?? null,
    /** A worker parked on a prompt only a human can answer is healthy, never a stall (worker-show). */
    waiting: Boolean(parsed?.observation?.agentWait),
    /** A chat-mode worker can be `live` with no `lastObservedAt`; its start is not evidence of silence. */
    agentWait: parsed?.observation?.agentWait ?? null
  }
}

/**
 * The link states that mean the worker will not run again (`bot-items-link-join.ts`). `completed` is not
 * one of them: it means the work finished, which is the item's advance, not stop 6.
 */
export const DEAD_LINK_STATES = new Set(['stopped', 'failed', 'missing'])

/**
 * One linked worker as the loop needs it. Why the link state *and* the host verdict: the item's link says
 * whether its record is settled (`stopped`, `failed`, `completed`), the host says whether the process is
 * still there (`live`, `exited`, `unverifiable`). Death needs both to agree it is over.
 */
export function workerFacts({ shown, link, now, ask = null }) {
  const lastObservedAt = shown?.lastObservedAt ?? null
  const settled = DEAD_LINK_STATES.has(String(link?.state))
  return {
    liveness: shown?.waiting ? 'waiting' : (shown?.liveness ?? 'unverifiable'),
    /**
     * §7 cause 6 is "no progress past the deadline, liveness confirmed", so death needs both halves: the
     * item's own record says the worker is gone, and it left no report. `exited` alone is what the host
     * says about a worker it released after a successful run.
     */
    dead: settled && !link?.report,
    /** Finished: the link settled as done or the worker left a report, so silence is not a stall. */
    finished: String(link?.state) === 'completed' || Boolean(link?.report),
    /** A stop the loop has to make itself before re-dispatching (§4: "a confirmed stop"). */
    stopConfirmed: String(link?.state) === 'stopped',
    /**
     * Silence needs a timestamp that dates activity. A chat-mode worker has no hook stream and no
     * `lastObservedAt`, and its start is not evidence that it went quiet — so silence is unknown, not old.
     */
    silentMinutes: lastObservedAt ? Math.max(0, Math.round((now - lastObservedAt) / 60_000)) : null,
    // A worker never read is not evidence of a stall: `livenessChecked` is false until worker-show answered.
    livenessChecked: Boolean(shown),
    seek: link?.latest ?? link?.ref ?? null,
    ref: link?.latest ?? link?.ref ?? null,
    ask
  }
}

/** `gh pr checks --json state`: one word, from the checks' own words. */
export function ciState(checks) {
  const states = (Array.isArray(checks) ? checks : []).map((check) =>
    String(check?.state ?? check?.conclusion ?? '').toUpperCase()
  )
  if (states.length === 0) {
    return 'pending'
  }
  if (
    states.some((state) =>
      ['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE'].includes(
        state
      )
    )
  ) {
    return 'red'
  }
  if (
    states.some((state) =>
      ['PENDING', 'IN_PROGRESS', 'QUEUED', 'EXPECTED', 'WAITING', 'REQUESTED', 'STALE'].includes(
        state
      )
    )
  ) {
    return 'pending'
  }
  return 'green'
}

/** The PR a chain of links points at, newest link first. */
export function pullRequestOf(links) {
  for (const link of (Array.isArray(links) ? links : []).toReversed()) {
    if (link?.pr?.shown && (link.kind === 'pr' || link.kind === 'dispatch')) {
      // A dispatch link's own ref is `dispatch:<id>`; the PR's ref is the one that resolves to a repo.
      return { ...link.pr, ref: link.pr.ref ?? link.ref }
    }
  }
  return null
}

/** The linked GitHub issue, when the host's cache has read one. */
export function issueLinkOf(links) {
  for (const link of (Array.isArray(links) ? links : []).toReversed()) {
    if (link?.kind === 'url' && /github\.com\/[^/]+\/[^/]+\/issues\/\d+/.test(String(link.ref))) {
      return link
    }
  }
  return null
}

// -------------------------------------------------------------------- the disposition

/**
 * §5: the disposition is an enum written in `doneMeans` before work starts. It is never defaulted — a
 * missing or unparseable value refuses the merge — so the whole first line must be the enum: "auto only if
 * Nathan agrees" is not `auto`.
 */
export function parseDisposition(doneMeans) {
  const first = String(doneMeans ?? '')
    .split('\n')[0]
    .trim()
  const match = /^(?:disposition:\s*)?(auto|pr-only)$/i.exec(first)
  return match ? match[1].toLowerCase() : null
}

export function guardedFiles(files) {
  return (Array.isArray(files) ? files : []).filter((file) =>
    GUARDED_PATHS.some((guard) => (guard.endsWith('/') ? file.startsWith(guard) : file === guard))
  )
}

/**
 * The disposition the loop works under. An unreadable change list is not "nothing is guarded": it is a
 * disposition the loop cannot state, and §5 refuses to guess one.
 */
export function dispositionFor({ doneMeans, changedFiles = [] }) {
  const declared = parseDisposition(doneMeans)
  if (!Array.isArray(changedFiles)) {
    return { disposition: null, declared, forced: false, guarded: [], unreadable: true }
  }
  const guarded = guardedFiles(changedFiles)
  if (guarded.length > 0) {
    return { disposition: 'pr-only', declared, forced: true, guarded, unreadable: false }
  }
  return { disposition: declared, declared, forced: false, guarded, unreadable: false }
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

/** The head the loop last saw for this item: what its markers are keyed by, and nothing global. */
export function itemHead(events, number) {
  const heads = (Array.isArray(events) ? events : [])
    .filter((row) => row?.item === number && typeof row.head === 'string' && row.head)
    .map((row) => row.head)
  return heads.at(-1) ?? null
}

/** §4's claim: a worker started for the item. The plan stage alone is not a claim. */
export function claimed(item) {
  return (item?.links ?? []).some((link) => link?.kind === 'dispatch')
}

/**
 * §10's cap counters for one item, counted from the log rather than stored anywhere else — the log is the
 * only record that exists before the loop has run once, which is why §12 warns it cannot be backfilled.
 * `reviewRounds` is not here: the reviewer counts its own rounds into the artifact.
 */
export function countCaps(events, number, now = Date.now()) {
  const rows = (Array.isArray(events) ? events : []).filter((row) => row?.item === number)
  const dayStart = now - (now % 86_400_000)
  const starts = (row) => ['dispatch', 'fix', 'review'].includes(row.act)
  // Stop 4's "raise the cap" answer is what un-spends a budget; without it an answer leaves the item stuck.
  const raised = rows.filter(
    (row) => row.row === 'any-owner-answer' && row.option === 'raise'
  ).length
  return {
    gateAttempts: Math.max(
      0,
      rows.filter((row) => row.row === 'gates-fail-fixable').length - raised
    ),
    workerTurns: rows.filter(starts).length,
    // One re-dispatch is allowed per item (§4), and it counts from the log, not from the links.
    workerRetries: rows.filter((row) => row.row === 'any-worker-stalled').length,
    workerStarts: (Array.isArray(events) ? events : []).filter(
      (row) => starts(row) && Date.parse(row.at ?? '') >= dayStart
    ).length
  }
}

/**
 * Rows whose act is per *base*, not per head: a rebase that leaves a textual conflict in place does not
 * change the head, so keying the row on the head alone spends it on the next base that conflicts too —
 * the second base is never logged, and stop 5 ("twice") is unreachable.
 */
export const BASE_SCOPED_ROWS = new Set(['pr-open-conflict-first'])

/**
 * The same decision twice is one transition: an item's row is spent once per head, and once per base for a
 * row that acts on a base. A row recorded as failed is not spent — the act did not happen, and the caps
 * count the attempt, so a crash loop still reaches stop 4 rather than retrying for ever.
 */
export function alreadyActed(events, { item, row, head, baseRefOid = null }) {
  const perBase = BASE_SCOPED_ROWS.has(row)
  return (Array.isArray(events) ? events : []).some(
    (entry) =>
      entry?.item === item &&
      entry.row === row &&
      entry.head === head &&
      entry.ok !== false &&
      (!perBase || String(entry.baseRefOid ?? 'unknown') === String(baseRefOid ?? 'unknown'))
  )
}

export { markerPath, readJson, unwrapCliResult } from './marker-files.mjs'

/**
 * §4's "head reported, cheap checks pass" needs a producer, and the only process that knows it is the
 * session that ran them. So it writes one marker: `<loop>/head/<item>.json` =
 * `{ head, cheapChecks: pass|fail, failing: string[], at }`, via
 * `loop-step --record-head --item <n> --head <sha> --cheap-checks pass|fail`. Without it the two
 * in-progress rows are unreachable, and the loop has no head for an item with no PR yet.
 */
export function headReportPath(dir, number) {
  return markerPath(dir, 'head', `${String(number)}.json`)
}

export function readHeadReport(dir, number) {
  const parsed = readJson(headReportPath(dir, number))
  return parsed && typeof parsed.head === 'string' && parsed.head ? parsed : null
}

export function storeHeadReport({
  dir,
  number,
  head,
  cheapChecks,
  failing = [],
  now = new Date()
}) {
  const report = {
    head,
    cheapChecks: cheapChecks === 'pass' ? 'pass' : 'fail',
    failing: (Array.isArray(failing) ? failing : String(failing ?? '').split(',')).filter(Boolean),
    at: now.toISOString()
  }
  mkdirSync(join(dir, 'head'), { recursive: true })
  writeFileSync(headReportPath(dir, number), `${JSON.stringify(report, null, 2)}\n`)
  return report
}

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

/** Every artifact on disk, newest first — what the round counter and the covered delta read. */
export function readArtifacts(dir) {
  const reviewed = join(dir, 'review')
  if (!existsSync(reviewed)) {
    return []
  }
  return readdirSync(reviewed)
    .filter((name) => name.endsWith('.json'))
    .map((name) => readJson(join(reviewed, name)))
    .filter((artifact) => artifact && Array.isArray(artifact.findings))
    .sort((a, b) => String(b.recordedAt ?? '').localeCompare(String(a.recordedAt ?? '')))
}

/**
 * §6: "a script parses it and stores it by SHA beside the gate markers". The reviewer's answer is the
 * input, `review-packets/verdict.mjs` is the parser, and this is the store — no second verdict dialect.
 * The round number is derived, because a hardcoded 1 makes stop 1 unreachable.
 */
export function storeVerdictAnswer({ dir, head, answer, number = null, now = new Date() }) {
  const parsed = parseVerdict(answer)
  if (!parsed.ok) {
    return { ok: false, problem: parsed.problem }
  }
  const previous = readArtifacts(dir).filter(
    (artifact) => artifact.item === number || number === null
  )
  const rounds = number === null ? 1 : previous.length + 1
  const artifact = {
    head,
    item: number,
    rounds,
    roundHeads: [
      ...new Set([...previous.flatMap((entry) => entry.roundHeads ?? [entry.head]), head])
    ],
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

/** Whether the unit gate has a verdict for this revision at all, which is not the same as passing it. */
function unitMarkerExists(cacheDir, head) {
  if (!cacheDir || !existsSync(cacheDir)) {
    return false
  }
  const prefix = `${head.slice(0, 12)}-`
  return readdirSync(cacheDir).some((name) => name.startsWith(prefix) && name.endsWith('.json'))
}

/**
 * The gate markers, or null when the gates have not run for this head. Why the tri-state matters: "no
 * marker" reported as a failure dispatches a fix worker against a head nobody gated, twice, and then
 * spends the gate budget — the failure mode this loop exists to avoid.
 */
export function readGateMarkers({ commonDir, cacheDir, allowlistPath, head, git = null }) {
  // A caller with its own tree passes its own reader: both verdict walks run `git` in the caller's cwd.
  const read = git ? { git } : {}
  const lint = lintVerdictProblem({ commonDir, revision: head, ...read })
  const unit = unitVerdictProblem({ cacheDir, revision: head, allowlistPath, ...read })
  if (lint === null && unit === null) {
    return { verdict: 'pass', unit: 'pass', lint: 'pass', failing: [], problem: null }
  }
  const lintMarker = readJson(join(commonDir, 'orca-lint', `${head.slice(0, 12)}.json`))
  /**
   * Why null and not `fail`: a gate failed *for this head* only when this head has its marker. Dispatching a
   * worker at a head nobody gated is how an ordinary `src/` diff spends the gate budget on a suite nobody ran.
   * Why after the verdicts: both walk neutral ancestors, so a docs-only commit on a gated head passes.
   */
  if (!lintMarker && !unitMarkerExists(cacheDir, head)) {
    return null
  }
  return {
    verdict: 'fail',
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
  if (pr?.state === 'closed') {
    // A PR closed without merging is neither open nor merged; no §4 row describes it, and the ticker says so.
    return 'pr-closed'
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
export function artifactCovers(artifact, head, changedFilesSinceArtifact) {
  if (!artifact || !head) {
    return false
  }
  return verdictCovers(artifact, head) || coveredDelta(artifact, changedFilesSinceArtifact)
}

/** The artifact for the head the loop last reviewed for this item, if any. */
export function artifactFor({ dir, events, number }) {
  const reviewed = (Array.isArray(events) ? events : []).filter(
    (row) => row?.item === number && typeof row.head === 'string' && row.head
  )
  for (const row of reviewed.toReversed()) {
    const artifact = readVerdictArtifact(dir, row.head)
    if (artifact) {
      return artifact
    }
  }
  return null
}

/**
 * The same verdict from the merge gate's own store. Why the loop reads both: one reviewer's answer has two
 * writers — `loop-step --record-verdict` here, `review-verdict-artifact.mjs --record` there — and two stores
 * that do not see each other made a recorded verdict invisible to whichever side read second. Normalised to
 * this store's shape (`head`, `findings`, `coveredHeads`); `buildState` turns a `blocked` verdict into an
 * open finding, so the loop cannot read a block as a clean review.
 */
export function gateArtifactFor({ commonDir, events, number }) {
  if (!commonDir) {
    return null
  }
  const reviewed = (Array.isArray(events) ? events : []).filter(
    (row) => row?.item === number && typeof row.head === 'string' && row.head
  )
  for (const row of reviewed.toReversed()) {
    const artifact = readArtifact({ commonDir, revision: row.head })
    if (artifact) {
      return { ...artifact, rounds: 1, roundHeads: [artifact.head], coveredHeads: [] }
    }
  }
  return null
}

/**
 * §6's "the reviewer's word governs": a `blocked` artifact is open work even when every finding it lists reads
 * resolved, which is why `artifactProblem` refuses it. Both verdict stores meet here, so both are normalised
 * into the shape the rows read — otherwise a block with nothing open reads as a clean review and a pr-only
 * item is closed as reviewed on it.
 */
function withBlockedVerdict(artifact) {
  if (!artifact || artifact.verdict !== 'blocked') {
    return artifact
  }
  const findings = Array.isArray(artifact.findings) ? artifact.findings : []
  if (openFindings({ findings }).length > 0) {
    return artifact
  }
  return {
    ...artifact,
    findings: [
      ...findings,
      {
        severity: 'BLOCKER',
        file: null,
        resolved: false,
        title: 'the reviewer recorded a blocked verdict'
      }
    ]
  }
}

/** One item's state: exactly the record `nextAction` reads, and nothing the records do not hold. */
export function buildState({
  item,
  stage,
  head = null,
  artifact = null,
  changedSinceArtifact = null,
  gates = null,
  caps = {},
  disposition = null,
  hold = false,
  mergeHold = false,
  issue = 'open',
  ci = null,
  ciFailing = [],
  base = { moved: false, conflict: false, conflictBases: [], conflictCount: 0 },
  worker = null,
  reviewer = { failures: 0 },
  answer = null,
  merged = false,
  baseRed = false
}) {
  const verdictArtifact = withBlockedVerdict(artifact)
  const coversHead = verdictArtifact
    ? artifactCovers(verdictArtifact, head?.sha ?? null, changedSinceArtifact)
    : false
  return {
    status: item?.status ?? 'planned',
    stage,
    head,
    verdict: verdictArtifact
      ? { ...verdictArtifact, rounds: verdictArtifact.rounds ?? 1, coversHead }
      : null,
    gates,
    caps,
    disposition,
    claim: { taken: claimed(item) },
    ci,
    ciFailing,
    base,
    worker,
    reviewer,
    issue,
    answer,
    hold,
    mergeHold,
    merged,
    baseRed,
    doneMeans: item?.doneMeans ?? null,
    openFindings: openFindings(verdictArtifact).length
  }
}

#!/usr/bin/env node
// The verdict artifact: what the reviewer wrote, parsed, stored by revision, and what it covers.
//
// Why an artifact and not the PR body's claim line: a claim line is prose the implementer writes, so it
// can say the review happened. Bot spec §6 has the reviewer emit a block carrying the head SHA, every
// finding with its severity and resolved flag, and the verdict; a script parses that and stores it beside
// the gate markers. `merge-if-ready` reads only that store, so nothing a branch author types can merge.
//
// Why the covered delta is here rather than in the merge gate: it is a statement about this artifact —
// which commits since the reviewed head touch only what a MINOR/NIT finding named — so the artifact owns
// it, the merge gate only asks.
//
//   node local/review-verdict-artifact.mjs --record <artifact.json>    # parse + store by revision
//   node local/review-verdict-artifact.mjs --show <revision>           # the stored artifact
//   node local/review-verdict-artifact.mjs --coverage <revision>       # does it still cover the head
//
// Exit: 0 for a decision, 1 when the artifact is unusable, 2 for a usage problem.

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { BLOCKING, SEVERITIES } from './review-packets/verdict.mjs'
import { REVIEWER } from './pr-body-claims.mjs'

export const ARTIFACT_VERSION = 1
export const VERDICT_DIR_NAME = 'orca-review-verdicts'
/** Severities a fix may touch without a new review, and the only ones the delta rule reads. */
export const LOW_RISK = new Set(['MINOR', 'NIT'])
export const FULL_SHA = /^[0-9a-f]{40}$/

/** Why beside the gate markers: `orca-gate/` and `orca-lint/` already key by revision in the same dir. */
export function verdictDir(commonDir) {
  return join(commonDir, VERDICT_DIR_NAME)
}

export function artifactPath(commonDir, revision) {
  return join(verdictDir(commonDir), `${String(revision).slice(0, 12)}.json`)
}

/** A finding's line span: `range: [start, end]`, or a single `line`. Null when neither is usable. */
export function findingRange(finding) {
  if (Array.isArray(finding?.range) && finding.range.length === 2) {
    const [start, end] = finding.range.map((value) => Number(value))
    return Number.isSafeInteger(start) && Number.isSafeInteger(end) && end >= start
      ? { start, end }
      : null
  }
  const line = Number(finding?.line)
  return Number.isSafeInteger(line) && line > 0 ? { start: line, end: line } : null
}

/**
 * Parse the reviewer's artifact. Every refusal is structural, so an artifact that half-parses is never
 * stored: an unparseable artifact refuses the merge (spec §5, "a missing or unparseable doneMeans
 * refuses" is the same rule for the same reason).
 */
export function parseArtifact(raw) {
  let artifact = raw
  if (typeof raw === 'string') {
    try {
      artifact = JSON.parse(raw)
    } catch (error) {
      return { ok: false, problem: `the artifact is not JSON: ${error.message}` }
    }
  }
  if (!artifact || typeof artifact !== 'object' || Array.isArray(artifact)) {
    return { ok: false, problem: 'the artifact is not an object' }
  }
  if (artifact.version !== ARTIFACT_VERSION) {
    return {
      ok: false,
      problem: `the artifact records version ${JSON.stringify(artifact.version ?? null)}, and this reader is version ${ARTIFACT_VERSION}`
    }
  }
  if (!FULL_SHA.test(String(artifact.head ?? ''))) {
    return { ok: false, problem: 'the artifact names no full head SHA' }
  }
  if (artifact.verdict !== 'clean' && artifact.verdict !== 'blocked') {
    return {
      ok: false,
      problem: `the artifact's verdict is ${JSON.stringify(artifact.verdict ?? null)}, which is neither "clean" nor "blocked"`
    }
  }
  if (!Array.isArray(artifact.findings)) {
    return { ok: false, problem: 'the artifact has no findings list' }
  }
  for (const [index, finding] of artifact.findings.entries()) {
    const label = `finding ${finding?.id ?? index}`
    if (!SEVERITIES.includes(finding?.severity)) {
      return {
        ok: false,
        problem: `${label} has severity ${JSON.stringify(finding?.severity ?? null)}`
      }
    }
    if (typeof finding.resolved !== 'boolean') {
      return { ok: false, problem: `${label} has no resolved flag, so its state is unknown` }
    }
    if (typeof finding.file !== 'string' || finding.file === '') {
      return { ok: false, problem: `${label} names no file` }
    }
    if (LOW_RISK.has(finding.severity) && findingRange(finding) === null) {
      return {
        ok: false,
        problem: `${label} names no line or range, so a fix to it could not be covered`
      }
    }
  }
  return { ok: true, artifact }
}

/** Why a blocked verdict refuses even with every finding marked resolved: the reviewer's word governs. */
export function artifactProblem(artifact) {
  if (!artifact) {
    return 'no verdict artifact'
  }
  // Why the reviewer is checked here: an artifact from any other model is a review, not the review §6 names —
  // and the one place that decides who reviews is `pr-body-claims.mjs`, so the set is derived from it.
  const accepted = new Set([
    `${REVIEWER.provider}/${REVIEWER.alias}`,
    `${REVIEWER.provider}-${REVIEWER.alias}`,
    REVIEWER.name
  ])
  if (!accepted.has(String(artifact.reviewer))) {
    return `the verdict artifact for ${String(artifact.head).slice(0, 10)} records the reviewer ${JSON.stringify(artifact.reviewer ?? null)}, and this gate accepts ${[...accepted].join(', ')}`
  }
  if (String(artifact.thinking) !== REVIEWER.thinking) {
    return `the verdict artifact for ${String(artifact.head).slice(0, 10)} ran at ${JSON.stringify(artifact.thinking ?? null)}, and the reviewer runs at ${REVIEWER.thinking}`
  }
  if (artifact.verdict !== 'clean') {
    return `the verdict artifact for ${String(artifact.head).slice(0, 10)} is "${artifact.verdict}"`
  }
  const open = artifact.findings.filter(
    (finding) => BLOCKING.has(finding.severity) && finding.resolved !== true
  )
  return open.length
    ? `the verdict artifact for ${String(artifact.head).slice(0, 10)} carries ${open.length} unresolved blocking finding(s): ${open.map((finding) => finding.id ?? finding.title ?? finding.file).join(', ')}`
    : null
}

export function storeArtifact({ commonDir, artifact }) {
  mkdirSync(verdictDir(commonDir), { recursive: true })
  const path = artifactPath(commonDir, artifact.head)
  // Why: a stored "blocked" is the round's own answer, and a later clean artifact for the same head can
  // only come from a re-run that never happened. Overwriting it would erase the block silently.
  const existing = readArtifact({ commonDir, revision: artifact.head })
  if (existing?.verdict === 'blocked' && artifact.verdict === 'clean') {
    throw new Error(
      `a blocked artifact is already stored for ${artifact.head.slice(0, 10)}; a clean one for the same head would erase it`
    )
  }
  writeFileSync(path, `${JSON.stringify(artifact, null, 2)}`)
  return path
}

/** Why a damaged file is a missing artifact rather than a crash: it refuses the merge either way. */
export function readArtifact({ commonDir, revision }) {
  const path = artifactPath(commonDir, revision)
  if (!existsSync(path)) {
    return null
  }
  try {
    const parsed = parseArtifact(readFileSync(path, 'utf8'))
    return parsed.ok ? parsed.artifact : null
  } catch {
    return null
  }
}

/** Every stored artifact, newest by the revision's commit date. Damaged files are skipped, not fatal. */
export function storedArtifacts(commonDir) {
  const dir = verdictDir(commonDir)
  if (!existsSync(dir)) {
    return []
  }
  const artifacts = []
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) {
      continue
    }
    try {
      const parsed = parseArtifact(readFileSync(join(dir, name), 'utf8'))
      if (parsed.ok) {
        artifacts.push(parsed.artifact)
      }
    } catch {
      // A damaged artifact is a missing verdict.
    }
  }
  return artifacts
}

/**
 * The changed spans of ONE file's zero-context patch: `{ old, new, hunks }`, each span `{ start, end }` or
 * null when that side has no line in the hunk.
 *
 * Why `-U0`: a unified hunk carries three lines of context either side, so a one-line fix to a finding at
 * line 40 arrives as a hunk starting at 37 and no finding's range would contain it.
 *
 * Why both sides: a hunk's old side is what the review described and its new side is what lands. Reading
 * only the new side let `@@ -5,200 +4,0 @@` — two hundred deleted lines — read as the single line 5.
 *
 * Why a patch with no hunks is the whole file on both sides: a binary, a mode change or a deletion is a
 * change this rule cannot place, and reading it as "nothing changed" would cover a change nobody reviewed.
 */
export function parseZeroContextSpans(patch) {
  const hunks = []
  for (const line of String(patch ?? '').split('\n')) {
    const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line)
    if (match) {
      hunks.push({
        old: spanOf(match[1], match[2] === undefined ? 1 : match[2]),
        new: spanOf(match[3], match[4] === undefined ? 1 : match[4]),
        // Why both anchors: a zero-count side has no span, and its anchor line is the only thing left to
        // compare against a finding. Emitting the spans alone made every pure insertion uncovered.
        oldAnchor: Number(match[1]),
        newAnchor: Number(match[3])
      })
    }
  }
  if (hunks.length === 0) {
    const whole = { start: 1, end: Number.MAX_SAFE_INTEGER }
    return { old: whole, new: whole, hunks: [] }
  }
  return {
    old: unionOf(hunks.map((hunk) => hunk.old)),
    new: unionOf(hunks.map((hunk) => hunk.new)),
    hunks
  }
}

/** Why null on a zero count: git writes `@@ -5 +4,0 @@` for a deleted fifth line, and that hunk has no new
 *  side to compare against a finding's range. */
function spanOf(start, count) {
  const from = Number(start)
  const length = Number(count)
  return length === 0 ? null : { start: from, end: from + length - 1 }
}

function unionOf(spans) {
  const present = spans.filter(Boolean)
  if (present.length === 0) {
    return null
  }
  return {
    start: Math.min(...present.map((span) => span.start)),
    end: Math.max(...present.map((span) => span.end))
  }
}

/** `1-4`, or `—` for a side the hunk does not have. */
export function describeSpan(span) {
  if (!span) {
    return '—'
  }
  return span.start === span.end ? String(span.start) : `${span.start}-${span.end}`
}

/**
 * The cumulative change from a reviewed revision to a head: its commits, its merge commits, and per file the
 * old side (in the reviewed revision's coordinates, which is what a finding names) and the new side.
 *
 * Why cumulative and not commit by commit: findings name lines in the reviewed revision, so a later commit's
 * own coordinates mean nothing to them. Ten commits that each insert a line at line 5 are ten covered hunks
 * in their own coordinates and one uncovered span here.
 *
 * Why the file list comes from `--name-only -z` and each patch from a per-file diff: a `diff --git` header
 * quotes a path that needs it, and a section this reader failed to attribute would silently cover the
 * change. The authoritative list also catches the file whose patch has no hunks at all.
 */
export function deltaSince({ from, to, gitRun = git }) {
  if (!from || !to || from === to) {
    return { commits: [], files: [], mergeCommits: [] }
  }
  let log, merges, names
  try {
    log = gitRun(['log', '--format=%H%x09%s', `${from}..${to}`])
    merges = gitRun(['rev-list', '--merges', `${from}..${to}`])
    names = gitRun(['diff', '--name-only', '-z', '--no-renames', from, to])
  } catch {
    return null
  }
  const files = names
    .split('\0')
    .filter(Boolean)
    .map((file) => {
      // Why `:(top,literal)` and not `--literal-pathspecs`: that is a GIT-level option and `git diff` rejects it
      // as an argument ("usage: git diff"). The pathspec magic does the same job in the position it belongs,
      // and `top` keeps a run from a subdirectory comparing the same paths.
      const patch = gitRun(['diff', '--no-renames', '-U0', from, to, '--', `:(top,literal)${file}`])
      return { file, ...parseZeroContextSpans(patch) }
    })
  return {
    commits: log
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [sha, subject = ''] = line.split('\t')
        return { sha, subject }
      }),
    files,
    mergeCommits: merges.split('\n').filter(Boolean)
  }
}

/** The files a fix may touch, and the spans inside them, from the low-risk findings only. */
export function lowRiskRanges(artifact) {
  const byFile = new Map()
  for (const finding of artifact?.findings ?? []) {
    if (!LOW_RISK.has(finding.severity)) {
      continue
    }
    const range = findingRange(finding)
    if (range) {
      byFile.set(finding.file, [...(byFile.get(finding.file) ?? []), range])
    }
  }
  return byFile
}

/**
 * Whether the cumulative delta touches only what a MINOR/NIT finding named. A refusal carries the file and
 * the span that left the findings' ranges, because a voided verdict has to say what voided it.
 *
 * Why per hunk: a file's hunks union into one span, so two fixes to two MINORs in one file (lines 10 and 40)
 * read as one span from 10 to 40 and an insertion anywhere between them rode along.
 *
 * Why a side with no lines still counts: a pure insertion's OLD side is empty, and skipping it let an
 * insertion 20 lines below the finding be covered — its anchor, the reviewed line it sits after, is what gets
 * checked. A pure deletion's new side is skipped: its position is the old side's, already checked.
 *
 * Why a merge commit voids it outright: `git show` prints a combined diff for a merge, which omits every
 * file identical to one parent — a resolution that takes the other side's whole file shows as nothing.
 */
export function deltaCoveredBy({ artifact, delta }) {
  const ranges = lowRiskRanges(artifact)
  if (!delta) {
    return {
      covered: false,
      commits: [],
      uncovered: [],
      reason: 'the commits since the reviewed head could not be compared'
    }
  }
  if (delta.mergeCommits.length > 0) {
    return {
      covered: false,
      commits: delta.commits,
      uncovered: [],
      reason: `${delta.mergeCommits.length} merge commit(s) after the review, whose combined diff hides files`
    }
  }
  const uncovered = []
  for (const { file, old, new: next, hunks } of delta.files) {
    const allowed = ranges.get(file) ?? []
    // A file with no hunks is already a whole-file span on both sides, so it takes the same test.
    const parts = hunks.length > 0 ? hunks : [{ old, new: next, oldAnchor: 1, newAnchor: 1 }]
    const outside = parts.find((hunk) => !allowed.some((range) => withinHunk(hunk, range)))
    if (outside) {
      uncovered.push({
        file,
        lines: describeSpan(old ?? next),
        old: describeSpan(outside.old ?? next),
        new: describeSpan(outside.new)
      })
    }
  }
  return { covered: uncovered.length === 0, commits: delta.commits, uncovered, reason: null }
}

/** The old side is always answered — by its span, or by the line a zero-count side sits at. */
function withinHunk(hunk, range) {
  const oldSpan = hunk.old ?? { start: hunk.oldAnchor, end: hunk.oldAnchor }
  return within(oldSpan, range) && within(hunk.new, range)
}

/** A side with no lines cannot leave a range, so only a present side is compared. */
function within(span, range) {
  return span === null || (span.start >= range.start && span.end <= range.end)
}

/**
 * The artifact that governs `head`: one recorded for it, one a kept rebase carried onto it, or the nearest
 * reviewed ancestor whose delta is covered.
 *
 * Why only the NEAREST ancestor: falling back past one lets a newer blocked round be bypassed by an older
 * clean one — the re-check says BLOCKER at a line, the next commit touches that line, and the older clean
 * verdict still "covers" it.
 *
 * Why a non-covering artifact is returned rather than null: the reader needs the file and span that voided
 * it, and "no artifact" and "an artifact this delta outgrew" are opposite answers to give an implementer.
 * `covered` is the field that decides; the artifact beside it is the evidence.
 */
export function coveringArtifact({ commonDir, head, gitRun = git, artifacts = null }) {
  const store = artifacts ?? storedArtifacts(commonDir)
  // Why the exact artifact FIRST: a carry says "this head inherits that review", and a later review recorded
  // for this very head is the newer word — consulting the carry first would let it override a block.
  const exact = store.find((artifact) => artifact.head === head)
  if (exact) {
    return { artifact: exact, delta: [], covered: true, uncovered: [], carried: false }
  }
  const carried = carriedArtifact({ commonDir, head, store })
  if (carried) {
    return carried
  }
  const ancestors = store.filter(
    (artifact) => artifact.head !== head && isAncestor(gitRun, artifact.head, head)
  )
  // Why the maximal set and not a sort: two reviewed heads can carry the same commit timestamp, and picking by
  // time then let an older clean artifact precede a newer blocked one. A candidate that is an ancestor of
  // another candidate is not the nearest by ancestry, whatever the clock says.
  const maximal = ancestors.filter(
    (artifact) =>
      !ancestors.some(
        (other) => other !== artifact && isAncestor(gitRun, artifact.head, other.head)
      )
  )
  if (maximal.length > 1) {
    return {
      artifact: null,
      delta: null,
      covered: false,
      uncovered: [],
      carried: false,
      reason: `${maximal.length} reviewed heads descend from each other in no order (${maximal.map((artifact) => artifact.head.slice(0, 8)).join(', ')}), so none of them is the nearest`
    }
  }
  const nearest = maximal[0]
  if (!nearest) {
    return { artifact: null, delta: null, covered: false, uncovered: [], carried: false }
  }
  const delta = deltaSince({ from: nearest.head, to: head, gitRun })
  return {
    artifact: nearest,
    delta: delta?.commits ?? null,
    ...deltaCoveredBy({ artifact: nearest, delta }),
    carried: false
  }
}

/**
 * The pull request's own scope against the artifact's: does the review start at or below the point this branch
 * leaves the base? Why it matters: an artifact reviewed `parent..child` merges the child into main along with
 * everything between main and the parent — reviewed nowhere — and every other check still passes.
 */
export function reviewScopeProblem({ artifact, base, head, gitRun = git }) {
  if (!artifact) {
    return { ok: true }
  }
  if (!FULL_SHA.test(String(artifact.base ?? ''))) {
    return { ok: false, reason: 'the artifact records no base revision' }
  }
  let forkPoint
  try {
    forkPoint = gitRun(['merge-base', base, head]).trim()
  } catch (error) {
    return {
      ok: false,
      reason: `the merge-base of the base and the head is unreadable (${error.message})`
    }
  }
  // Why this direction: the reviewed range has to START at or below the point the branch leaves the base, or
  // the commits between that point and the review's own base are merged with nobody having read them. A
  // review of `parent..child` is exactly that case.
  if (!isAncestor(gitRun, artifact.base, forkPoint)) {
    return {
      ok: false,
      reason: `the review was formed against ${artifact.base.slice(0, 10)}, which is ahead of ${forkPoint.slice(0, 10)} where this branch leaves the base, so everything between them merges unreviewed`
    }
  }
  return { ok: true }
}

/** Why an ancestor check: `git log from..to` is empty when `to` is BEHIND `from`, and an empty delta reads as
 *  "nothing changed", which would cover a stacked branch's head by its child's artifact. */
export function isAncestor(gitRun, ancestor, descendant) {
  if (!ancestor || !descendant) {
    return false
  }
  if (ancestor === descendant) {
    return true
  }
  try {
    gitRun(['merge-base', '--is-ancestor', ancestor, descendant])
    return true
  } catch {
    return false
  }
}

/** Where a kept rebase records that a new head inherits an old artifact's verdict. */
export function carryPath(commonDir) {
  return join(verdictDir(commonDir), 'carry.json')
}

export function readCarry(commonDir) {
  try {
    return JSON.parse(readFileSync(carryPath(commonDir), 'utf8'))
  } catch {
    return {}
  }
}

/** Why a record and not a re-key: the artifact names the revision that was reviewed, and rewriting that would
 *  claim a review of a head nobody read. The seam the rebase proved travels with it. */
export function recordCarry({ commonDir, from, to, seam, at = new Date().toISOString() }) {
  const carry = readCarry(commonDir)
  carry[to] = { from, seam, at }
  mkdirSync(verdictDir(commonDir), { recursive: true })
  writeFileSync(carryPath(commonDir), `${JSON.stringify(carry, null, 2)}\n`)
  return carry[to]
}

function carriedArtifact({ commonDir, head, store }) {
  const carry = readCarry(commonDir)[head]
  if (!carry) {
    return null
  }
  const artifact = store.find((candidate) => candidate.head === carry.from)
  return artifact
    ? { artifact, delta: [], covered: true, uncovered: [], carried: true, seam: carry.seam ?? null }
    : null
}

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
}

function gitCommonDir() {
  return git(['rev-parse', '--path-format=absolute', '--git-common-dir']).trim()
}

function head() {
  return git(['rev-parse', 'HEAD']).trim()
}

function main() {
  const argv = process.argv.slice(2)
  const [verb, value] = argv
  if (!['--record', '--show', '--coverage'].includes(verb)) {
    console.error(
      'usage: node local/review-verdict-artifact.mjs --record <path> | --show [revision] | --coverage [revision]'
    )
    process.exit(2)
  }
  if (verb === '--record' && !value) {
    console.error('review-verdict-artifact: --record needs a path to the reviewer’s artifact')
    process.exit(2)
  }
  const commonDir = gitCommonDir()
  if (verb === '--record') {
    const parsed = parseArtifact(readFileSync(value, 'utf8'))
    if (!parsed.ok) {
      console.error(`review-verdict-artifact: ${parsed.problem}`)
      process.exit(1)
    }
    console.log(storeArtifact({ commonDir, artifact: parsed.artifact }))
    return
  }
  if (verb === '--show') {
    const artifact = readArtifact({ commonDir, revision: value ?? head() })
    console.log(JSON.stringify(artifact, null, 2))
    process.exit(artifact ? 0 : 1)
  }
  if (verb === '--coverage') {
    const revision = value ?? head()
    const found = coveringArtifact({ commonDir, head: revision })
    console.log(
      JSON.stringify(
        {
          head: revision,
          artifactHead: found.artifact?.head ?? null,
          covered: found.covered,
          carried: found.carried ?? false,
          deltaCommits: (found.delta ?? []).length,
          reason: found.reason ?? null,
          uncovered: found.uncovered
        },
        null,
        2
      )
    )
    process.exit(found.covered ? 0 : 1)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main()
}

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
  writeFileSync(path, `${JSON.stringify(artifact, null, 2)}\n`)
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
 * Every changed span in a zero-context patch, as `{ file, start, end }` on the new side.
 *
 * Why `-U0` and not the default: a unified hunk carries three lines of context either side, so a one-line
 * fix to a finding at line 40 arrives as a hunk starting at 37 and no finding's range would ever contain
 * it. With zero context the span is the changed lines exactly.
 *
 * Why a file section with no hunks becomes a whole-file span: a binary, a mode change, a pure rename or a
 * deletion is a change to that file the delta rule cannot place, and reading it as "nothing changed"
 * would cover a change nobody reviewed.
 */
export function parseZeroContextHunks(patch) {
  const hunks = []
  let file = null
  let sawHunk = false
  const closeSection = () => {
    if (file !== null && !sawHunk) {
      hunks.push({ file, start: 1, end: Number.MAX_SAFE_INTEGER })
    }
  }
  for (const line of String(patch ?? '').split('\n')) {
    const header = /^\+\+\+ (?:b\/)?(.+)$/.exec(line)
    const section = /^diff --git a\/.* b\/(.+)$/.exec(line)
    if (section) {
      closeSection()
      // Why the header path: a binary or mode-only change has a `diff --git` line and no `+++` line, and a
      // section with no file would leave that change uncovered instead of whole-file.
      file = section[1]
      sawHunk = false
      continue
    }
    if (header) {
      file = header[1] === '/dev/null' ? file : header[1]
      continue
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line)
    if (hunk && file !== null) {
      sawHunk = true
      const start = Number(hunk[1])
      const count = hunk[2] === undefined ? 1 : Number(hunk[2])
      // Why +1 on an empty span: git writes `@@ -5 +4,0 @@` for a deleted fifth line, so the position the
      // deletion lands on is start + 1.
      hunks.push(
        count === 0
          ? { file, start: start + 1, end: start + 1 }
          : { file, start, end: start + count - 1 }
      )
    }
  }
  closeSection()
  return hunks
}

/** The commits and changed spans between two revisions, or null when git cannot answer the range. */
export function deltaSince({ from, to, gitRun = git }) {
  if (!from || !to || from === to) {
    return []
  }
  let log
  try {
    log = gitRun(['log', '--format=%H%x09%s', `${from}..${to}`])
  } catch {
    return null
  }
  return log
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [sha, subject = ''] = line.split('\t')
      return {
        sha,
        subject,
        hunks: parseZeroContextHunks(
          gitRun(['show', '--format=', '--no-renames', '--unified=0', sha])
        )
      }
    })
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
 * Whether `commits` (from `deltaSince`) touch only what a MINOR/NIT finding named.
 * `covered: false` comes with the reasons, because a voided verdict has to say which commit voided it.
 */
export function deltaCoveredBy({ artifact, commits }) {
  const ranges = lowRiskRanges(artifact)
  const uncovered = []
  for (const commit of commits ?? []) {
    for (const hunk of commit.hunks) {
      const allowed = ranges.get(hunk.file) ?? []
      const inside = allowed.some((range) => hunk.start >= range.start && hunk.end <= range.end)
      if (!inside) {
        uncovered.push({
          sha: commit.sha,
          subject: commit.subject,
          file: hunk.file,
          lines: `${hunk.start === hunk.end ? hunk.start : `${hunk.start}-${hunk.end}`}`
        })
      }
    }
  }
  return { covered: uncovered.length === 0, commits: commits ?? [], uncovered }
}

/**
 * The artifact that governs `head`: one recorded for it, or one whose reviewed head is followed only by
 * covered commits. Why the nearest first: an older artifact that still covers the head is the weaker
 * claim, so a later review's artifact wins.
 *
 * Why a non-covering artifact is returned rather than null: the reader needs the commit that voided it, and
 * "no artifact" and "an artifact this delta outgrew" are opposite answers to give an implementer. `covered`
 * is the field that decides; the artifact beside it is the evidence.
 */
export function coveringArtifact({ commonDir, head, gitRun = git, artifacts = null }) {
  const store = artifacts ?? storedArtifacts(commonDir)
  const exact = store.find((artifact) => artifact.head === head)
  if (exact) {
    return { artifact: exact, delta: [], covered: true, uncovered: [] }
  }
  const candidates = store
    .filter((artifact) => artifact.head !== head)
    .sort((left, right) => commitTime(gitRun, right.head) - commitTime(gitRun, left.head))
  let nearest = null
  for (const artifact of candidates) {
    const commits = deltaSince({ from: artifact.head, to: head, gitRun })
    if (commits === null) {
      continue
    }
    const coverage = deltaCoveredBy({ artifact, commits })
    if (coverage.covered) {
      return { artifact, delta: commits, ...coverage }
    }
    if (nearest === null || coverage.uncovered.length < nearest.uncovered.length) {
      nearest = { artifact, delta: commits, ...coverage }
    }
  }
  return nearest ?? { artifact: null, delta: null, covered: false, uncovered: [] }
}

function commitTime(gitRun, revision) {
  try {
    return Number(gitRun(['show', '-s', '--format=%ct', revision]).trim())
  } catch {
    return 0
  }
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
          deltaCommits: (found.delta ?? []).length,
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

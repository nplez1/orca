#!/usr/bin/env node
// The merge decision: recorded state in, one action out.
//
// Why every precondition is a total function of recorded state: this is the script that lands a branch on
// `main` with nobody watching. A judgement call here is a judgement call nobody reviews, so each input is a
// file a bot or a gate wrote, and a missing input refuses rather than defaulting (§5: a missing or
// unparseable `doneMeans` refuses; it never defaults to `auto`).
//
// Why the PR body is never read: a claim line is prose the implementer writes, so "Reviewed by Opus 5.5",
// tells the gate what its author wanted it to believe. Only the reviewer's artifact counts, stored by
// revision beside the gate markers (`local/review-verdict-artifact.mjs`).
//
// Why `open-pr.mjs`'s diff-scope rule rather than its gate 2: gate 2 is the claim line, and it is exactly
// the thing this boundary replaces. Gates 1 and 3 stay, because "targeted tests are enough" is a statement
// about the diff's shape and the unit-gate and lint verdicts are records of runs.
//
// Why shadow mode is a counter rather than a flag: the first ten merges run the whole decision and merge
// nothing, and the log is the only way to learn whether the decision was right before it is trusted.
//
//   node local/merge-if-ready.mjs --pr 123 --done-means auto            # decide, merge nothing
//   node local/merge-if-ready.mjs --pr 123 --done-means auto --enforce  # may merge
//   node local/merge-if-ready.mjs --record-artifact artifact.json
//
// Exit: 0 merged or allowed to merge (shadow included), 1 refused, 2 for a usage or environment problem.

import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { evaluateBaseHealth, baseVerdicts, readHold, readRepairs } from './base-health.mjs'
import { changedPathsIn } from './fork-owned-paths.mjs'
import { baseGateInputs, evaluateGuarded, reviewerChange } from './guarded-paths.mjs'
import { mergeDir, acquireLock, releaseLock } from './merge-lock.mjs'
import { lintGateProblem, needsFullUnitGate, unitGateVerdict } from './open-pr.mjs'
import {
  artifactProblem,
  coveringArtifact,
  parseArtifact,
  storeArtifact
} from './review-verdict-artifact.mjs'

/** §10's default: the first ten merges are decisions that merge nothing. */
export const SHADOW_LIMIT = 10
export const DISPOSITIONS = ['auto', 'pr-only']
/**
 * The checks that have to be present and green, by job name in `.github/workflows/fork-pr-gates.yml`.
 * Why a list and not "whatever reported": zero checks is not green, so the set has to be named here.
 */
export const DEFAULT_REQUIRED_CHECKS = ['typecheck', 'changed-lines', 'lint']
const GREEN_STATES = new Set(['success', 'pass', 'passed'])

/** `auto` or `pr-only`, from the enum or a JSON object carrying it. Nothing else, and no default. */
export function parseDoneMeans(text) {
  if (text === null || text === undefined || String(text).trim() === '') {
    return { ok: false, problem: 'the item records no doneMeans, so its disposition is unknown' }
  }
  let value = String(text).trim()
  if (value.startsWith('{')) {
    try {
      value = String(JSON.parse(value)?.disposition ?? '')
    } catch (error) {
      return { ok: false, problem: `doneMeans is not JSON: ${error.message}` }
    }
  }
  const disposition = value
    .trim()
    .replace(/^["']|["']$/g, '')
    .toLowerCase()
  if (!DISPOSITIONS.includes(disposition)) {
    return {
      ok: false,
      problem: `doneMeans reads ${JSON.stringify(value.trim() || null)}, which is neither "auto" nor "pr-only"`
    }
  }
  return { ok: true, disposition }
}

function checkName(check) {
  return String(check?.name ?? '').trim()
}

function checkState(check) {
  return String(check?.state ?? check?.bucket ?? check?.conclusion ?? '').toLowerCase()
}

function splitRequired(required) {
  const parts = String(required)
    .split('/')
    .map((part) => part.trim())
    .filter(Boolean)
  return parts.length === 2
    ? { workflow: parts[0], name: parts[1] }
    : { workflow: null, name: parts[0] }
}

function matches(check, wanted) {
  const name = checkName(check).replace(/\s+\(.*\)$/, '')
  if (name !== wanted.name) {
    return false
  }
  return wanted.workflow === null || String(check?.workflow ?? '').trim() === wanted.workflow
}

/**
 * Is CI green for this head? Three separate refusals, because they mean different things: nothing reported
 * at all (the workflow never ran, or a branch with no PR), a named check that never reported, and a check
 * that reported anything but success. Why a name is required rather than "all present checks are green":
 * with an empty check list that rule is vacuously true, which merges a branch CI never looked at.
 */
export function checkProblem(checks, required = DEFAULT_REQUIRED_CHECKS) {
  const list = Array.isArray(checks) ? checks : []
  const wanted = (required ?? []).filter(Boolean)
  if (wanted.length === 0) {
    return 'no required checks are named, so green cannot be established'
  }
  if (list.length === 0) {
    return 'no checks are reported for this head, and zero checks is not green'
  }
  const reported = list.map(checkName).filter(Boolean).join(', ')
  for (const name of wanted) {
    const target = splitRequired(name)
    const found = list.filter((check) => matches(check, target))
    if (found.length === 0) {
      return `the required check ${JSON.stringify(name)} is not present (reported: ${reported})`
    }
    const red = found.filter((check) => !GREEN_STATES.has(checkState(check)))
    if (red.length > 0) {
      return `the required check ${JSON.stringify(name)} is ${checkState(red[0]) || 'in an unknown state'}`
    }
  }
  return null
}

/**
 * Gates 1 and 3 on the head. Gate 1 is `open-pr.mjs`'s diff-scope rule: a global input needs the cached
 * suite PASS, an ordinary change is verified by its targeted tests. The allowlist and the gate inputs come
 * from the base, so a branch cannot widen the red set or defang a gate script to pass itself.
 */
export function gatesFor({
  head,
  changedPaths,
  allowlistText,
  gateInputs,
  commonDir,
  unitVerdict = unitGateVerdict,
  lintProblem = lintGateProblem
} = {}) {
  const scope = needsFullUnitGate(changedPaths)
  let unit
  if (!scope.required) {
    unit = { ok: true, reason: `gate 1 not required — ${scope.why}`, verdict: null }
  } else {
    const result = unitVerdict(head, { commonDir, allowlistText, gateInputs })
    unit = {
      ok: result.ok,
      reason: result.ok ? null : result.reason,
      verdict: result.verdict ?? null
    }
  }
  const lint = lintProblem(head, { commonDir })
  return { unit, lint: { ok: lint === null, reason: lint }, scope }
}

/** Shadow-mode state: how many merge decisions have been logged instead of performed. */
export function shadowPath(commonDir) {
  return join(mergeDir(commonDir), 'shadow.json')
}

export function shadowState({ commonDir, limit = SHADOW_LIMIT } = {}) {
  const path = shadowPath(commonDir)
  const recorded = existsSync(path) ? safeJson(path) : null
  const count = Number(recorded?.merges ?? 0)
  return { enabled: count < limit, count, limit, log: recorded?.log ?? [] }
}

export function recordShadowDecision({
  commonDir,
  entry,
  limit = SHADOW_LIMIT,
  at = new Date().toISOString()
}) {
  const state = shadowState({ commonDir, limit })
  const log = [...state.log, { ...entry, at }].slice(-limit)
  const next = { merges: state.count + 1, log }
  mkdirSync(mergeDir(commonDir), { recursive: true })
  writeFileSync(shadowPath(commonDir), `${JSON.stringify(next, null, 2)}\n`)
  return { ...state, count: state.count + 1, enabled: state.count + 1 < limit, log }
}

function safeJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

/**
 * The decision. Every refusal is collected rather than thrown, because the useful artifact of a refusal is
 * the whole list of what is missing: a decision that names one problem per tick costs a tick per problem.
 *
 * `merge` is true only when nothing refused and shadow mode is off. `shadow` is true when the decision was
 * to merge but the counter has not yet spent its first `limit` merges — the caller logs it and merges
 * nothing, so shadow mode exercises the whole path without the action.
 */
export function evaluateMerge({
  head = null,
  base = null,
  pr = null,
  hold = { active: false },
  doneMeans = null,
  guarded = { disposition: null, forced: [], problems: [] },
  baseInputs = { problems: [] },
  baseHealth = { status: 'unknown', red: false },
  artifact = null,
  artifactProblemText = null,
  coverage = { covered: false, uncovered: [] },
  gates = {
    unit: { ok: false, reason: 'the gates were not read' },
    lint: { ok: false, reason: 'the gates were not read' }
  },
  checks = [],
  checksProblem = null,
  required = DEFAULT_REQUIRED_CHECKS,
  shadow = { enabled: false, count: 0, limit: SHADOW_LIMIT },
  lock = { ok: true }
} = {}) {
  const refusals = []
  const passes = []
  if (hold?.active) {
    refusals.push(
      `the global hold is set (${hold.source ?? 'unknown source'}): ${hold.reason ?? 'no reason recorded'}`
    )
  }
  if (guarded?.disposition === 'pr-only') {
    const named = (guarded.forced ?? [])
      .map((entry) => `${String(entry.path)} (${String(entry.reason)})`)
      .join('; ')
    refusals.push(
      `the diff touches a guarded path, so the disposition is pr-only: ${String(named)}`
    )
  }
  for (const problem of guarded?.problems ?? []) {
    refusals.push(`guarded paths: ${String(problem)}`)
  }
  const parsed = parseDoneMeans(doneMeans)
  if (!parsed.ok) {
    refusals.push(parsed.problem)
  } else if (parsed.disposition !== 'auto') {
    refusals.push(`the disposition is "${String(parsed.disposition)}", so nothing merges`)
  } else {
    passes.push('disposition auto')
  }
  if (baseHealth?.red) {
    refusals.push(`the base is red (${baseHealth.status}), so nothing merges until it is repaired`)
  } else {
    passes.push(`base ${String(baseHealth?.status ?? 'unknown')}`)
  }
  for (const problem of baseInputs?.problems ?? []) {
    refusals.push(`base inputs: ${String(problem)}`)
  }
  if (artifactProblemText) {
    refusals.push(artifactProblemText)
  } else if (!artifact) {
    refusals.push(
      'no parsed verdict artifact for this revision, and a review claim in a PR body is not a verdict'
    )
  } else {
    passes.push(`verdict artifact ${artifact.head.slice(0, 10)} (${artifact.verdict})`)
    if (!coverage?.covered) {
      const named = (coverage?.uncovered ?? [])
        .slice(0, 3)
        .map((item) => `${String(item.sha).slice(0, 8)} ${String(item.file)}:${String(item.lines)}`)
        .join('; ')
      refusals.push(
        named
          ? `commits since the reviewed head touch more than the MINOR/NIT findings' files and ranges: ${named}`
          : `the commits since the reviewed head could not be compared with the MINOR/NIT findings, so the verdict does not cover this head`
      )
    } else if (artifact.head !== head) {
      passes.push(
        `covered delta: ${(coverage?.delta ?? []).length} commit(s) since ${artifact.head.slice(0, 10)}`
      )
    }
  }
  for (const [name, gate] of [
    ['gate 1 (unit)', gates.unit],
    ['gate 3 (lint)', gates.lint]
  ]) {
    if (gate?.ok) {
      if (gate.reason) {
        passes.push(`${String(name)} — ${String(gate.reason)}`)
      }
    } else {
      refusals.push(
        `${String(name)} has not passed on ${String(head ?? 'this head').slice(0, 10)}: ${String(gate?.reason ?? 'no reason recorded')}`
      )
    }
  }
  const ci = checksProblem ?? checkProblem(checks, required)
  if (ci) {
    refusals.push(`CI: ${ci}`)
  } else {
    passes.push(`CI green: ${required.join(', ')}`)
  }
  if (lock?.ok === false) {
    refusals.push(
      `another merge holds the lock (pid ${lock.holder?.pid ?? 'unknown'} in ${lock.holder?.note ?? 'an unnamed item'})`
    )
  }
  const wouldMerge = refusals.length === 0
  const shadowLog = wouldMerge && shadow?.enabled
  return {
    pr,
    head,
    base,
    decision: wouldMerge ? (shadowLog ? 'shadow-log' : 'merge') : 'refuse',
    merge: wouldMerge && !shadowLog,
    shadow: shadowLog,
    shadowCount: shadow?.count ?? 0,
    shadowLimit: shadow?.limit ?? SHADOW_LIMIT,
    refusals,
    passes
  }
}

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim()
}

function show(revision, path) {
  try {
    return execFileSync('git', ['show', `${revision}:${path}`], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 16 * 1024 * 1024
    })
  } catch {
    return null
  }
}

/**
 * The reported checks, or why they could not be read. Why a problem and not an empty list: a `gh` that
 * failed and a head nobody reported on both look like "no checks", and only one of them is a fact about CI.
 */
function safeChecks({ pr, checksFile }) {
  if (checksFile) {
    const parsed = safeJson(checksFile)
    const checks = Array.isArray(parsed) ? parsed : parsed?.checks
    return Array.isArray(checks)
      ? { checks, problem: null }
      : { checks: [], problem: `${checksFile} holds no checks list` }
  }
  try {
    const out = execFileSync(
      'gh',
      ['pr', 'checks', String(pr), '--json', 'name,state,bucket,link'],
      {
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024
      }
    )
    return { checks: JSON.parse(out), problem: null }
  } catch (error) {
    return {
      checks: [],
      problem: `\`gh pr checks ${String(pr)}\` could not be read: ${String(error?.message ?? error).split('\n')[0]}`
    }
  }
}

export function parseArgs(argv) {
  const options = { base: 'origin/main', head: null, required: [], dryRun: false, enforce: false }
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]
    const value = argv[index + 1]
    if (
      flag === '--pr' ||
      flag === '--base' ||
      flag === '--head' ||
      flag === '--done-means' ||
      flag === '--checks-file' ||
      flag === '--record-artifact'
    ) {
      const key = flag.slice(2).replace(/-([a-z])/g, (_, char) => char.toUpperCase())
      options[key] = flag === '--pr' && Number.isFinite(Number(value)) ? Number(value) : value
      index += 1
    } else if (flag === '--require') {
      options.required.push(value)
      index += 1
    } else if (flag === '--dry-run') {
      options.dryRun = true
    } else if (flag === '--enforce') {
      options.enforce = true
    } else if (flag === '--help' || flag === '-h') {
      options.help = true
    } else {
      throw new Error(`Unknown argument: ${flag}`)
    }
  }
  return options
}

export function usage() {
  return `Usage: node local/merge-if-ready.mjs --pr <n> --done-means <auto|pr-only> [options]

  --base <ref>            base branch tip (default origin/main)
  --head <sha>            the head to merge (default: the branch's HEAD)
  --require <name>        a check that must be present and green (repeatable; default ${DEFAULT_REQUIRED_CHECKS.join(', ')})
  --checks-file <json>    read the checks from a file instead of \`gh pr checks\`
  --enforce               allow the merge; without it this decides and merges nothing
  --record-artifact <p>   parse the reviewer's artifact and store it by revision, then exit

Merges only when every precondition is met: no global hold, an auto disposition, a clean base, a parsed
verdict artifact covering this head (a commit touching more than the MINOR/NIT findings' files and ranges
voids it), gates 1 and 3 on this head, and every named CI check present and green — zero checks is not
green. The first ${SHADOW_LIMIT} allowed merges are logged and merge nothing; \`--enforce\` does not skip that.
`
}

function main() {
  let options
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error(`merge-if-ready: ${error.message}\n${usage()}`)
    process.exit(2)
  }
  if (options.help) {
    console.log(usage())
    return
  }
  const commonDir = git(['rev-parse', '--path-format=absolute', '--git-common-dir'])
  if (options.recordArtifact) {
    const parsed = parseArtifact(readFileSync(options.recordArtifact, 'utf8'))
    if (!parsed.ok) {
      console.error(`merge-if-ready: ${parsed.problem}`)
      process.exit(1)
    }
    console.log(storeArtifact({ commonDir, artifact: parsed.artifact }))
    return
  }
  const head = options.head ? git(['rev-parse', options.head]) : git(['rev-parse', 'HEAD'])
  const base = git(['rev-parse', options.base])
  const changedPaths = changedPathsIn(`${base}...${head}`)
  const reviewer = reviewerChange(
    show(base, 'local/pr-body-claims.mjs'),
    show(head, 'local/pr-body-claims.mjs')
  )
  const guarded = evaluateGuarded({ changedPaths, reviewer })
  const baseInputs = baseGateInputs({ base })
  const recorded = baseVerdicts({ base, commonDir })
  const baseHealth = evaluateBaseHealth({
    base,
    verdict: recorded.verdict,
    lintVerdict: recorded.lintVerdict,
    repairs: readRepairs({ commonDir })
  })
  const coverage = coveringArtifact({ commonDir, head })
  const gates = gatesFor({
    head,
    changedPaths,
    allowlistText: baseInputs.allowlistText,
    gateInputs: baseInputs.gateInputs,
    commonDir
  })
  const read = options.pr
    ? safeChecks({ pr: options.pr, checksFile: options.checksFile })
    : { checks: [], problem: 'no pull request given, so CI cannot be green' }
  const checks = read.checks
  const shadow = shadowState({ commonDir })
  const required = options.required.length ? options.required : DEFAULT_REQUIRED_CHECKS
  const evaluate = (lock) =>
    evaluateMerge({
      head,
      base,
      pr: options.pr ?? null,
      hold: readHold({ commonDir }),
      doneMeans: options.doneMeans,
      guarded,
      baseInputs,
      baseHealth,
      artifact: coverage.artifact,
      artifactProblemText: coverage.artifact ? artifactProblem(coverage.artifact) : null,
      coverage,
      gates,
      checks,
      checksProblem: read.problem,
      required,
      shadow,
      lock
    })
  const lock = options.enforce
    ? acquireLock({ commonDir, revision: head, note: `pr ${options.pr ?? '?'}` })
    : { ok: true }
  let decision
  try {
    decision = evaluate(lock)
    if (decision.merge && options.enforce && !options.dryRun) {
      execFileSync(
        'gh',
        ['pr', 'merge', String(options.pr), '--merge', '--match-head-commit', head],
        { stdio: 'inherit' }
      )
    }
  } finally {
    if (lock.ok && options.enforce) {
      releaseLock({ commonDir })
    }
  }
  const mergeNow = decision.merge && options.enforce && !options.dryRun
  if (decision.shadow) {
    recordShadowDecision({
      commonDir,
      entry: { pr: decision.pr, head, refusals: decision.refusals, passes: decision.passes }
    })
  }
  const report = { ...decision, merged: mergeNow, enforced: options.enforce }
  console.log(JSON.stringify(report, null, 2))
  process.exit(decision.merge || decision.shadow ? 0 : 1)
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main()
}

#!/usr/bin/env node
// Does a gate failure reproduce on the base? Four answers, one of which parks the item.
//
// Why this question is a script: bot spec §4 sends a red gate to `waiting` plus one base repair only when
// the failure *reproduces* on the base. Guessing that from the failure text costs a session, and guessing
// it wrongly parks a branch that has a real defect. So the comparison is failure identities — `file ›
// test` — taken from the same judge the gate uses, at the merge-base.
//
// Why the verdicts and not a second suite run: `local/gate-unit.mjs` already wrote a verdict per revision,
// and its `unexpected` list is the gate's own blocking set. Reading it is free; re-running the suite to
// learn the same thing is twenty-five minutes. `--run-head` still exists for the case where no verdict is
// on record, and it runs through `local/unit-suite-run.mjs` — the same runner, so the identities are the
// same shape.
//
//   node local/base-repro.mjs                          # head vs the merge-base, from recorded verdicts
//   node local/base-repro.mjs --base-report b.json --head-report h.json
//   node local/base-repro.mjs --run-head               # run the head suite here first
//
// Exit: 0 for an answered decision, 2 for a usage or environment problem.

import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import {
  allowlistFingerprint,
  governingCachedVerdict,
  resolvedGateCacheDir
} from './gate-verdict-cache.mjs'
import { allowlistEntries, collectCases, judge } from './unit-gate-judgement.mjs'
import { runSuite } from './unit-suite-run.mjs'

export const DECISIONS = ['reproduces', 'does-not', 'flaky', 'could-not-run']
/** Only a reproduced failure is a base repair; the other answers belong to the branch. */
export const PARKS_ITEM = new Set(['reproduces'])

export const identity = (failure) => `${failure.file} › ${failure.test}`

/**
 * Evidence in the one shape the comparison reads: which identities failed, which passed, and whether the
 * run that produced it is complete enough to speak. Why `complete` travels with it — a missing or aborted
 * run is not evidence that a test passed, and reading it as one would answer `does-not`.
 */
export function emptyEvidence(source, problem = null) {
  return { source, failed: new Set(), passed: new Set(), complete: false, problem }
}

export function evidenceFromCases(
  { failures = [], passes = [] },
  { source, complete = true } = {}
) {
  return {
    source,
    failed: new Set(failures.map(identity)),
    passed: new Set(passes.map(identity)),
    complete,
    problem: null
  }
}

/**
 * A cached gate verdict as evidence.
 *
 * `unexpected` is the gate's blocking set. `known` — the allowlisted reds — is base evidence only: on the
 * head a known red is exactly what the allowlist excuses, so counting it as a head failure made a real branch
 * defect a "mixed set" and answered `flaky` for ever on a machine with known reds. `flaky` is a case that
 * failed the suite and passed its isolated re-run, so it is both failed and passed, which is what the
 * comparison calls flaky.
 */
export function evidenceFromVerdict(verdict, { source, includeKnown = true } = {}) {
  if (!verdict) {
    return emptyEvidence(
      source,
      'no verdict recorded for this revision; record one with: orca-queue node local/gate-unit.mjs'
    )
  }
  const failed = [
    ...(verdict.unexpected ?? []),
    ...(includeKnown ? (verdict.known ?? []).map((item) => item.failure) : []),
    ...(verdict.flaky ?? [])
  ]
  return evidenceFromCases({ failures: failed, passes: verdict.flaky ?? [] }, { source })
}

/** A raw Vitest JSON report, judged against the allowlist so only the gate's blocking set counts. */
export function evidenceFromReport(report, { manifest, source }) {
  const cases = collectCases(report)
  const judged = judge(allowlistEntries(manifest), cases.failures, cases.passes)
  return evidenceFromCases(
    { failures: judged.unexpected, passes: cases.passes },
    { source, complete: Array.isArray(report?.testResults) && report.testResults.length > 0 }
  )
}

/**
 * Per identity: did it fail on the base, pass there, or is it the branch's own test? Why per identity and
 * not per set: one mixed failure set is the common case, and "the suite fails on the base too" is not a
 * licence to park a branch whose own test is the thing that reds.
 */
export function classifyIdentities(head, base) {
  const failedOnBase = union(base.failed)
  const passedOnBase = union(base.passed)
  return [...head.failed].map((key) => {
    const failed = failedOnBase.has(key)
    const passed = passedOnBase.has(key)
    const kind =
      failed && passed ? 'flaky' : failed ? 'reproduced' : passed ? 'head-only' : 'absent-on-base'
    return { key, kind, failedOnBase: failed, passedOnBase: passed }
  })
}

/** Several evidence sets' identities, as one set: a base read twice is one base. */
function union(sets) {
  return new Set((sets ?? []).flatMap((set) => [...(set ?? [])]))
}

/**
 * The four answers. `base` may be several evidence sets — two runs of the same suite disagreeing about one
 * test is flakiness, and that is information no single run carries.
 */
export function compareFailureIdentities({ head, base } = {}) {
  const baseSets = (Array.isArray(base) ? base : [base]).filter(Boolean)
  if (!head || !head.complete) {
    return verdict('could-not-run', head?.problem ?? 'the head run is not usable', {
      head,
      baseSets
    })
  }
  if (head.failed.size === 0) {
    return verdict(
      'could-not-run',
      'the head reported no failing identity, so nothing is reproduced',
      {
        head,
        baseSets
      }
    )
  }
  const unusable = baseSets.filter((set) => !set?.complete)
  if (baseSets.length === 0 || unusable.length === baseSets.length) {
    return verdict(
      'could-not-run',
      unusable[0]?.problem ?? 'no base evidence, so a reproduction cannot be shown',
      { head, baseSets }
    )
  }
  const classified = classifyIdentities(head, {
    failed: baseSets.map((set) => set.failed),
    passed: baseSets.map((set) => set.passed)
  })
  const reproduced = classified.filter((item) => item.kind === 'reproduced')
  const flaky = classified.filter((item) => item.kind === 'flaky')
  const branchOwn = classified.filter(
    (item) => item.kind === 'head-only' || item.kind === 'absent-on-base'
  )
  if (flaky.length > 0) {
    return verdict(
      'flaky',
      `${flaky.length} of ${classified.length} failing identity(ies) both failed and passed on the base`,
      { head, baseSets, classified }
    )
  }
  if (reproduced.length === classified.length) {
    return verdict(
      'reproduces',
      `all ${classified.length} failing identity(ies) fail on the base too`,
      {
        head,
        baseSets,
        classified
      }
    )
  }
  if (reproduced.length === 0) {
    return verdict(
      'does-not',
      `none of ${classified.length} failing identity(ies) fails on the base`,
      {
        head,
        baseSets,
        classified
      }
    )
  }
  return verdict(
    'flaky',
    `${reproduced.length} identity(ies) reproduce on the base and ${branchOwn.length} are the branch's own`,
    { head, baseSets, classified }
  )
}

function verdict(decision, reason, { head = null, baseSets = [], classified = [] } = {}) {
  return {
    decision,
    reason,
    parks: PARKS_ITEM.has(decision),
    reproduced: classified.filter((item) => item.kind === 'reproduced').map((item) => item.key),
    branchOwn: classified
      .filter((item) => item.kind === 'head-only' || item.kind === 'absent-on-base')
      .map((item) => item.key),
    flaky: classified.filter((item) => item.kind === 'flaky').map((item) => item.key),
    head: head?.source ?? null,
    base: baseSets.map((set) => set.source)
  }
}

export function recordedBaseRepro({ head, base = 'origin/main' } = {}) {
  const mergeBase = git(['merge-base', git(['rev-parse', base]), git(['rev-parse', head])])
  const commonDir = git(['rev-parse', '--path-format=absolute', '--git-common-dir'])
  // The allowlist from the merge-base, for the reason the CLI reads it there: the branch being judged must
  // not be able to widen its own allowlist.
  const allowlistText = gitUntrimmed(['show', `${mergeBase}:local/unit-known-red.json`])
  const recorded = (revision, includeKnown) =>
    evidenceFromVerdict(
      governingCachedVerdict({
        cacheDir: resolvedGateCacheDir({ commonDir }),
        revision,
        fingerprint: allowlistFingerprint(allowlistText),
        git: (args) => git(args)
      })?.verdict ?? null,
      { source: `verdict:${revision.slice(0, 10)}`, includeKnown }
    )
  // Why the head excludes the allowlisted reds and the base keeps them — the CLI's own rule, same reason.
  return compareFailureIdentities({
    head: recorded(head, false),
    base: [recorded(mergeBase, true)]
  }).decision
}

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim()
}

/**
 * The same reader without the trim. Why it matters here: `allowlistFingerprint` keys the verdict cache by the
 * allowlist's bytes, and a trimmed read hashed a different string than `gate-unit` did — so no verdict was
 * ever found and every comparison answered could-not-run.
 */
function gitUntrimmed(args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
}

export function parseArgs(argv) {
  const options = {
    base: 'origin/main',
    head: 'HEAD',
    headReport: null,
    baseReports: [],
    runHead: false,
    timeoutMs: 60 * 60 * 1000
  }
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]
    if (flag === '--run-head') {
      options.runHead = true
    } else if (flag === '--head-report') {
      options.headReport = argv[(index += 1)] ?? null
    } else if (flag === '--base-report') {
      options.baseReports = String(argv[(index += 1)] ?? '')
        .split(',')
        .filter(Boolean)
    } else if (flag === '--base' || flag === '--head') {
      options[flag.slice(2)] = argv[(index += 1)] ?? null
    } else if (flag === '--timeout-ms') {
      options.timeoutMs = Number(argv[(index += 1)])
    } else if (flag === '--help' || flag === '-h') {
      options.help = true
    } else {
      throw new Error(`Unknown argument: ${flag}`)
    }
  }
  return options
}

export function usage() {
  return `Usage: node local/base-repro.mjs [--base origin/main] [--head HEAD]
                                 [--head-report <vitest.json>] [--base-report <a.json[,b.json]>]
                                 [--run-head] [--timeout-ms N]

Answers \`reproduces\`, \`does-not\`, \`flaky\` or \`could-not-run\` by comparing failing identities
(\`file › test\`) at the merge-base with the head's. Only \`reproduces\` parks the item: it is the one
answer that says the branch broke nothing.

With no report paths the recorded gate verdicts are read, at the merge-base and at the head.
\`--run-head\` runs the head suite here first, through local/unit-suite-run.mjs.
`
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    return { unreadable: error.message }
  }
}

function recordedEvidence({ revision, commonDir, allowlistText, source, includeKnown = true }) {
  const found = governingCachedVerdict({
    cacheDir: resolvedGateCacheDir({ commonDir }),
    revision,
    fingerprint: allowlistFingerprint(allowlistText),
    git: (args) => git(args)
  })
  return evidenceFromVerdict(found?.verdict ?? null, { source, includeKnown })
}

function main() {
  let options
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error(`base-repro: ${error.message}\n${usage()}`)
    process.exit(2)
  }
  if (options.help) {
    console.log(usage())
    return
  }
  const head = git(['rev-parse', options.head])
  const baseTip = git(['rev-parse', options.base])
  const mergeBase = git(['merge-base', baseTip, head])
  const commonDir = git(['rev-parse', '--path-format=absolute', '--git-common-dir'])
  const allowlistText = gitUntrimmed(['show', `${mergeBase}:local/unit-known-red.json`])
  const manifest = JSON.parse(allowlistText)

  const headEvidence = options.headReport
    ? evidenceFromReport(readJson(options.headReport), { manifest, source: options.headReport })
    : options.runHead
      ? runHeadEvidence({ options, manifest })
      : recordedEvidence({
          revision: head,
          commonDir,
          allowlistText,
          // Why the head excludes the allowlisted reds and the base keeps them: a known red is the base's
          // accepted breakage, and counting it against the branch inverted the answer on this machine.
          includeKnown: false,
          source: `verdict:${head.slice(0, 10)}`
        })
  const baseEvidence = options.baseReports.length
    ? options.baseReports.map((path) =>
        evidenceFromReport(readJson(path), { manifest, source: path })
      )
    : [
        recordedEvidence({
          revision: mergeBase,
          commonDir,
          allowlistText,
          source: `verdict:${mergeBase.slice(0, 10)}`
        })
      ]
  const decision = compareFailureIdentities({ head: headEvidence, base: baseEvidence })
  console.log(JSON.stringify({ mergeBase, head, ...decision }, null, 2))
}

/**
 * Why the allowlist comes from the merge-base and not from HEAD: the branch under test is the thing being
 * judged, so a branch that widened the allowlist would remove its own failure from the evidence.
 */
function runHeadEvidence({ options, manifest }) {
  const dir = mkdtempSync(join(tmpdir(), 'orca-base-repro-'))
  const run = runSuite({
    reportPath: join(dir, 'report.json'),
    logPath: join(dir, 'run.log'),
    timeoutMs: options.timeoutMs,
    vitestArgs: [],
    forkTests: []
  })
  if (run.outcome !== 'complete') {
    return emptyEvidence('run:head', `the head suite ended as "${run.outcome}"`)
  }
  return evidenceFromReport(readJson(join(dir, 'report.json')), { manifest, source: 'run:head' })
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main()
}

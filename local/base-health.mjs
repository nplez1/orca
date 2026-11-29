#!/usr/bin/env node
// Whether the base itself is red, and the one hold that stops every merge when it is.
//
// Why this exists separately from the gates: a branch that fails the suite on a base which also fails it
// teaches the loop to spend a session "fixing" a branch that broke nothing. `base-repro` answers that
// question for one item; this answers it for everything, once, and its answer is a hold — a branch red
// against a red base is not a branch with a problem.
//
// Why the hold is a file and not a bot item: bot spec §9 makes it "one flag read by dispatch-guard,
// loop-step and merge-if-ready", and only a bot may write an item (§3 fact 1), so a script's lever is the
// flag. `source` is recorded so base-health clearing its own hold cannot clear Hermes's.
//
// Why one repair item: the red set repeats every tick. The key is the base revision plus the failing
// identities, and a local ledger of keys raised is what makes a second tick a no-op — a board read is
// attempted too, but the ledger is what the decision needs, because an unreadable board must not turn
// into six items about one red base.
//
//   node local/base-health.mjs                       # judge origin/main, set or clear the hold
//   node local/base-health.mjs --base <ref> --json
//   node local/base-health.mjs --hold "reason"       # Hermes
//   node local/base-health.mjs --release-hold [--source hermes]
//
// Exit: 0 for a completed judgement (green, red or unknown), 2 for a usage or environment problem.

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import {
  allowlistFingerprint,
  governingCachedVerdict,
  resolvedGateCacheDir
} from './gate-verdict-cache.mjs'
import { readLintVerdict } from './gate-lint-verdict.mjs'
import { mergeDir } from './merge-lock.mjs'

export const HOLD_SOURCE = 'base-health'
/** A board item in one of these states is history, not an open repair. */
const CLOSED_ITEM_STATUSES = new Set([
  'done',
  'closed',
  'completed',
  'resolved',
  'cancelled',
  'canceled'
])
export const REPAIR_BOT = 'bot:workflow-monitor'

export function holdPath(commonDir) {
  return join(mergeDir(commonDir), 'hold.json')
}

/** The record of repair keys already raised, so a repeating red set raises once. */
export function repairsPath(commonDir) {
  return join(mergeDir(commonDir), 'repairs.json')
}

export function readHold({ commonDir } = {}) {
  const path = holdPath(commonDir)
  let text
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    // Why only ENOENT is "no hold": EACCES, EISDIR and the rest mean a hold file exists that this process
    // cannot read, and reading that as absent would merge on a stop nobody could see.
    return error.code === 'ENOENT'
      ? { active: false }
      : {
          active: true,
          reason: `the hold file is unreadable (${error.code})`,
          source: 'unreadable'
        }
  }
  try {
    const hold = JSON.parse(text)
    // Why the spread first: a file carrying `active: false` is still a hold on disk, and reading it as no
    // hold is the one mistake this flag must never make.
    return hold && typeof hold === 'object'
      ? { ...hold, active: true }
      : { active: true, reason: 'the hold file is unreadable', source: 'unreadable' }
  } catch {
    return { active: true, reason: 'the hold file is unreadable', source: 'unreadable' }
  }
}

export function writeHold({
  commonDir,
  reason,
  source = HOLD_SOURCE,
  base = null,
  at = null
} = {}) {
  mkdirSync(mergeDir(commonDir), { recursive: true })
  const hold = {
    reason: String(reason ?? 'no reason recorded'),
    source,
    base,
    at: at ?? Date.now()
  }
  writeFileSync(holdPath(commonDir), `${JSON.stringify(hold, null, 2)}\n`)
  return { active: true, ...hold }
}

/**
 * Why `source` gates the clear: base-health owns only the hold it set. A Hermes hold names its own source,
 * and clearing it because the base went green would undo an owner decision.
 */
export function clearHold({ commonDir, source = HOLD_SOURCE } = {}) {
  const hold = readHold({ commonDir })
  if (!hold.active) {
    return { cleared: false, hold }
  }
  if (hold.source !== source) {
    return { cleared: false, hold, reason: `the hold was set by ${hold.source}` }
  }
  rmSync(holdPath(commonDir), { force: true })
  return { cleared: true, hold }
}

export function readRepairs({ commonDir } = {}) {
  const path = repairsPath(commonDir)
  if (!existsSync(path)) {
    return {}
  }
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return {}
  }
}

function writeRepairs({ commonDir, repairs }) {
  mkdirSync(mergeDir(commonDir), { recursive: true })
  writeFileSync(repairsPath(commonDir), `${JSON.stringify(repairs, null, 2)}\n`)
}

/** The failing identities a unit verdict carries, in the order the gate printed them. */
export function failingIdentities(verdict) {
  if (!verdict) {
    return []
  }
  return (verdict.unexpected ?? []).map((failure) => `${failure.file} › ${failure.test}`)
}

/**
 * The key one red base is filed under: a digest of what failed, and NOT the base revision.
 *
 * Why no revision: a docs-only commit on a still-red base carries the same governing verdict and the same
 * failures, and keying on the revision filed a second item for the first one's bug. A different red set is
 * a different repair, which the digest already says.
 */
export function repairKey({ verdict, lintVerdict }) {
  const evidence = [
    ...failingIdentities(verdict),
    ...(lintVerdict?.allPassed === false
      ? (lintVerdict.failed ?? []).map((step) => `lint:${step}`)
      : [])
  ].sort()
  return `base-repair:${createHash('sha256').update(evidence.join('\n')).digest('hex').slice(0, 12)}`
}

/**
 * Red, green or unknown, and whether the base needs repairs.
 *
 * Why green needs BOTH verdicts: a lint PASS with no unit verdict used to read as green, so a base that was
 * held for a red suite cleared its own hold the moment it advanced to a revision carrying only a lint
 * marker — with no evidence the suite had been repaired. Unknown does not clear a hold; only green does.
 *
 * Why a lint-red base with no unit verdict is red and not a crash: lint runs far more often than the suite,
 * so that is the ordinary shape, and reading `verdict.exitCode` on a null verdict killed the tick before it
 * could write the hold.
 */
export function evaluateBaseHealth({
  base,
  verdict,
  lintVerdict,
  repairs = {},
  board = null
} = {}) {
  const unitRed = verdict ? verdict.exitCode !== 0 : false
  const lintRed = lintVerdict ? lintVerdict.allPassed !== true : false
  const red = unitRed || lintRed
  if (!red) {
    const both = Boolean(verdict) && Boolean(lintVerdict)
    return {
      base,
      status: both ? 'green' : 'unknown',
      red: false,
      hold: { active: false },
      repair: null,
      evidence: {
        unit: verdict ? `exit ${verdict.exitCode}` : 'no verdict',
        lint: lintVerdict ? (lintVerdict.allPassed ? 'pass' : 'fail') : 'no verdict'
      }
    }
  }
  const key = repairKey({ verdict, lintVerdict })
  const failures = failingIdentities(verdict)
  const failedSteps = lintVerdict?.allPassed === false ? (lintVerdict.failed ?? []) : []
  const repair = {
    kind: 'repair',
    key,
    for: REPAIR_BOT,
    title: `Base ${String(base).slice(0, 10)} is red: ${failures.length} failing case(s), ${failedSteps.length} lint step(s)`,
    evidence: { base, failures, lintSteps: failedSteps },
    options: ['repair the base now', 'park every item until it is green']
  }
  // Why both sources: the ledger is what this script did, the board is what any bot did. Either one
  // naming the key means the item exists.
  // Why the status matters: an item that is closed names a repair somebody already did, so treating it as
  // "this repair exists" would file nothing the second time the same red set appeared.
  const onBoard =
    Array.isArray(board) &&
    board.some(
      (item) =>
        (item?.key === key || item?.repairKey === key) &&
        !CLOSED_ITEM_STATUSES.has(String(item?.status ?? '').toLowerCase())
    )
  const known = Object.hasOwn(repairs, key) || onBoard
  return {
    base,
    status: 'red',
    red: true,
    hold: { active: true, reason: repair.title, source: HOLD_SOURCE, base },
    repair: {
      ...repair,
      raise: !known,
      alreadyRaised: known,
      board: board === null ? 'unread' : 'read'
    },
    evidence: {
      unit: verdict ? `exit ${verdict.exitCode}` : 'no verdict',
      lint: lintRed ? 'fail' : 'pass',
      failures
    }
  }
}

/**
 * Why `hermes` is the default source for `--hold` and not `base-health`: the flag is the owner's stop reached
 * through Hermes (§9, the global hold), and recording it as base-health's own meant the next green base tick
 * cleared an owner decision.
 */
export function parseArgs(argv) {
  const options = {
    base: 'origin/main',
    json: false,
    hold: null,
    release: false,
    source: HOLD_SOURCE
  }
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]
    if (flag === '--json') {
      options.json = true
    } else if (flag === '--release-hold') {
      options.release = true
    } else if (
      flag === '--hold' ||
      flag === '--base' ||
      flag === '--source' ||
      flag === '--board'
    ) {
      const value = argv[(index += 1)]
      // Why a value is required: `--hold` with nothing after it used to fall through to a normal judgement
      // and set no hold at all, which reads as “the stop was applied” in a shell history.
      if (value === undefined || value.startsWith('--')) {
        throw new Error(`${flag} needs a value`)
      }
      options[flag.slice(2)] = value
      if (flag === '--hold' && !argv.includes('--source')) {
        options.source = 'hermes'
      }
    } else if (flag === '--help' || flag === '-h') {
      options.help = true
    } else {
      throw new Error(`Unknown argument: ${flag}`)
    }
  }
  return options
}

export function usage() {
  return `Usage: node local/base-health.mjs [--base origin/main] [--json]
       node local/base-health.mjs --hold "<reason>" [--source hermes]
       node local/base-health.mjs --release-hold [--source base-health]

Judges the base's recorded unit-gate and lint verdicts. A red base writes the global hold that
merge-if-ready, dispatch-guard and loop-step read, and files exactly one repair finding.

The global hold is one file, ${join('orca-merge', 'hold.json')}, under the repository's shared git dir.
`
}

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim()
}

/**
 * The same reader without the trim, for text whose bytes are part of a fingerprint: `gate-unit` hashes the
 * allowlist file as it is, so a trimmed read hashed a different string and no verdict was ever found.
 */
function gitUntrimmed(args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
}

function readBoard(path) {
  if (!path) {
    return null
  }
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    return Array.isArray(parsed) ? parsed : (parsed?.items ?? null)
  } catch {
    return null
  }
}

/** The base's own recorded verdicts. Why governing: a docs-only commit on the base does not void them. */
export function baseVerdicts({ base, commonDir, gitRun = git, gitRaw = gitUntrimmed }) {
  const allowlist = gitRaw(['show', `${base}:local/unit-known-red.json`])
  const cacheDir = resolvedGateCacheDir({ commonDir })
  const found = governingCachedVerdict({
    cacheDir,
    revision: base,
    fingerprint: allowlistFingerprint(allowlist),
    git: (args) => gitRun(args)
  })
  return { verdict: found?.verdict ?? null, lintVerdict: readLintVerdict(commonDir, base) }
}

/**
 * Write what a judgement implies: the hold, and the repair key on the ledger so a second tick files nothing.
 *
 * Why it is here and not in `main`: a base-health tick must never overwrite a hold it does not own. An
 * owner's "stop" and a red base are different reasons, and replacing the first with the second would make
 * the owner's hold clear itself the moment the base went green again.
 */
export function applyBaseHealth({ commonDir, decision, at = new Date().toISOString() }) {
  const existing = readHold({ commonDir })
  const result = { raised: false, retained: false, hold: existing }
  if (decision.red) {
    if (existing.active && existing.source !== HOLD_SOURCE) {
      result.retained = true
    } else {
      result.hold = writeHold({
        commonDir,
        reason: decision.hold.reason,
        source: HOLD_SOURCE,
        base: decision.base
      })
    }
  } else if (decision.status === 'green') {
    clearHold({ commonDir, source: HOLD_SOURCE })
    // Why the ledger is cleared with the hold: the key is the red set, not the revision, so a base that goes
    // red, is repaired, and goes red again for the same reasons would otherwise file nothing.
    writeRepairs({ commonDir, repairs: {} })
    result.hold = readHold({ commonDir })
    return result
  }
  if (decision.repair?.raise) {
    const repairs = readRepairs({ commonDir })
    repairs[decision.repair.key] = {
      raisedAt: at,
      title: decision.repair.title,
      for: REPAIR_BOT
    }
    writeRepairs({ commonDir, repairs })
    result.raised = true
  }
  return result
}

function main() {
  let options
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error(`base-health: ${error.message}\n${usage()}`)
    process.exit(2)
  }
  if (options.help) {
    console.log(usage())
    return
  }
  const commonDir = git(['rev-parse', '--path-format=absolute', '--git-common-dir'])
  if (options.release) {
    const result = clearHold({ commonDir, source: options.source })
    console.log(JSON.stringify(result, null, 2))
    return
  }
  if (options.hold !== null) {
    const hold = writeHold({ commonDir, reason: options.hold, source: options.source })
    console.log(JSON.stringify(hold, null, 2))
    return
  }
  const base = git(['rev-parse', options.base])
  const { verdict, lintVerdict } = baseVerdicts({ base, commonDir })
  const repairs = readRepairs({ commonDir })
  const board = readBoard(options.board)
  const decision = evaluateBaseHealth({ base, verdict, lintVerdict, repairs, board })
  const applied = applyBaseHealth({ commonDir, decision })
  const report = { ...decision, hold: applied.hold, retainedHold: applied.retained }
  console.log(
    options.json
      ? JSON.stringify(report, null, 2)
      : `base-health: ${String(base).slice(0, 10)} is ${decision.status}${decision.red ? ` — hold set: ${String(decision.hold.reason)}` : ''}`
  )
  if (applied.retained) {
    console.error(
      `base-health: ${String(applied.hold.source)} holds the flag already, so the repair is filed but the hold is left alone`
    )
  }
  if (applied.raised) {
    console.error(
      `repair finding for ${REPAIR_BOT}: ${decision.repair.key} — ${decision.repair.title}`
    )
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main()
}

#!/usr/bin/env node
// Which diffs the merge gate may not merge by itself, and the two values it reads at the base.
//
// Why a disposition and not a warning: every other precondition `merge-if-ready` checks is a claim about
// a branch, and a branch that edits the allowlist, the gate scripts, the workflows or the reviewer is
// graded by rules it changed. Bot spec §9 turns that into `pr-only` before any gate runs, so the owner
// merges by hand and the branch never becomes its own judge.
//
// Why the allowlist and the gate inputs are read from the BASE: `local/unit-known-red.json` decides which
// failures are allowed and `GATE_INPUT_PATHS` decide what a PASS means. Read from the branch, a branch
// that widened the allowlist or defanged a gate script would certify itself. `merge-if-ready` therefore
// takes both from here, which reads them with `git show <base>:<path>`.
//
//   node local/guarded-paths.mjs                       # HEAD against origin/main
//   node local/guarded-paths.mjs --base origin/main --head HEAD
//
// Exit: 0 for a decision, 1 when the diff cannot be resolved, 2 for a usage or environment problem.

import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { allowlistFingerprint } from './gate-verdict-cache.mjs'
import { allowlistAtHead, changedPathsIn, gateInputsAtHead } from './open-pr.mjs'

/** The two guarded files that already sit under a guarded prefix; named so a finding can say which. */
export const ALLOWLIST_PATH = 'local/unit-known-red.json'
export const REVIEWER_MODULE = 'local/pr-body-claims.mjs'

const GUARDED_PREFIXES = [
  { prefix: 'local/', reason: 'local/ is the fork tooling the gates themselves run' },
  { prefix: '.github/workflows/', reason: '.github/workflows/ decides what CI runs' },
  { prefix: 'config/', reason: 'config/ decides the gates, the build and the lint rules' }
]

const GUARDED_FILES = new Map([['AGENTS.md', 'AGENTS.md carries the review and gate rules']])

/**
 * Why the named files first: they sit inside guarded prefixes, so the prefix alone would answer, and the
 * finding a reader gets should name the allowlist or the reviewer rather than "local/".
 */
export function guardedReason(path) {
  if (typeof path !== 'string' || path === '') {
    return null
  }
  if (path === ALLOWLIST_PATH) {
    return 'the unit allowlist decides which failures are allowed'
  }
  if (path === REVIEWER_MODULE) {
    return 'the reviewer object decides who reviews and at what level'
  }
  const named = GUARDED_FILES.get(path)
  if (named) {
    return named
  }
  return GUARDED_PREFIXES.find((entry) => path.startsWith(entry.prefix))?.reason ?? null
}

/** `{ path, reason }` for every guarded path in `paths`, first occurrence only. */
export function guardedPathsIn(paths = []) {
  const seen = new Set()
  const guarded = []
  for (const path of paths) {
    const reason = guardedReason(path)
    if (reason && !seen.has(path)) {
      seen.add(path)
      guarded.push({ path, reason })
    }
  }
  return guarded
}

/** The `REVIEWER` object literal, comments and whitespace flattened, or null when the source has none. */
export function reviewerIdentity(source) {
  const text = String(source ?? '')
  const marker = 'export const REVIEWER = {'
  const start = text.indexOf(marker)
  if (start === -1) {
    return null
  }
  const end = closingBrace(text, start + marker.length - 1)
  return end === -1 ? null : stripLiteralComments(text.slice(start, end + 1))
}

function closingBrace(text, open) {
  let depth = 0
  for (let index = open; index < text.length; index += 1) {
    const char = text[index]
    if (char === '{') {
      depth += 1
    } else if (char === '}') {
      depth -= 1
      if (depth === 0) {
        return index
      }
    }
  }
  return -1
}

/**
 * Why comments go: the reason lines inside the literal are prose, and rewriting one would read as a
 * reviewer swap the owner would then have to merge by hand. Why strings survive: they are the values.
 */
function stripLiteralComments(literal) {
  return literal
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:])\/\/[^\n]*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Whether the branch rewrote `REVIEWER`. Why a missing side counts as changed: a module that cannot be
 * read at the base leaves nothing to compare against, and "unreadable" must not read as "unchanged".
 */
export function reviewerChange(baseSource, headSource) {
  const base = reviewerIdentity(baseSource)
  const head = reviewerIdentity(headSource)
  const readable = base !== null && head !== null
  return { base, head, readable, changed: !readable || base !== head }
}

/**
 * The allowlist text and the gate-input fingerprint as they are at `base` — the only source a merge may
 * use. `problems` is non-empty when the base cannot answer, which the caller must treat as a refusal.
 */
export function baseGateInputs({ base, gitRaw } = {}) {
  if (!base) {
    return {
      allowlistText: null,
      gateInputs: null,
      problems: ['no base revision, so the allowlist and gate inputs cannot be read from it']
    }
  }
  const allowlistText = allowlistAtHead(base, gitRaw)
  const gateInputs = gateInputsAtHead(base, gitRaw)
  const problems = []
  if (allowlistText === null) {
    problems.push(`cannot read ${ALLOWLIST_PATH} at the base ${String(base).slice(0, 10)}`)
  }
  // Why a problem and not silence: a null fingerprint makes the gate-1 lookup compare against nothing, which
  // silently drops the check instead of refusing on it.
  if (!gateInputs) {
    problems.push(`cannot fingerprint the gate inputs at the base ${String(base).slice(0, 10)}`)
  }
  return { allowlistText, gateInputs, problems }
}

/**
 * The override. `disposition` is `pr-only` when anything guarded changed, null when the merge gate may
 * proceed to its own preconditions. Why no-diff-evidence is a problem rather than a clean sweep: an
 * unreadable diff and a diff that genuinely touches nothing guarded must not both read as the second.
 */
export function evaluateGuarded({ changedPaths, reviewer = null } = {}) {
  const problems = []
  if (!Array.isArray(changedPaths) || changedPaths.filter(Boolean).length === 0) {
    problems.push('no changed-path evidence, so the diff cannot be shown to leave the gate alone')
  }
  const forced = guardedPathsIn(changedPaths ?? [])
  // Why first: the reviewer swap is the reason a reader most needs to see, and it is also the one reason
  // that survives a later narrowing of `local/**`.
  if (reviewer?.changed) {
    forced.unshift({
      path: REVIEWER_MODULE,
      reason: reviewer.readable
        ? 'REVIEWER changed, so the reviewer would be the branch’s own'
        : 'REVIEWER could not be read at the base, so a swap cannot be ruled out'
    })
  }
  return { disposition: forced.length ? 'pr-only' : null, forced, problems }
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

export function parseArgs(argv) {
  const options = { base: 'origin/main', head: 'HEAD' }
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]
    if (flag === '--base' || flag === '--head') {
      const value = argv[(index += 1)]
      if (!value) {
        throw new Error(`${flag} needs a revision`)
      }
      options[flag.slice(2)] = value
    } else if (flag === '--help' || flag === '-h') {
      options.help = true
    } else {
      throw new Error(`Unknown argument: ${flag}`)
    }
  }
  return options
}

export function usage() {
  return `Usage: node local/guarded-paths.mjs [--base origin/main] [--head HEAD]

Prints the disposition override for this diff as JSON. \`pr-only\` means a guarded path changed and the
merge gate must leave the PR for the owner: local/**, .github/workflows/**, config/**, AGENTS.md,
${ALLOWLIST_PATH}, or REVIEWER in ${REVIEWER_MODULE}.

The allowlist and the gate inputs are read from --base, never from --head.
`
}

function main() {
  let options
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error(`guarded-paths: ${error.message}\n${usage()}`)
    process.exit(2)
  }
  if (options.help) {
    console.log(usage())
    return
  }
  const base = git(['rev-parse', options.base])
  const head = git(['rev-parse', options.head])
  const changedPaths = changedPathsIn(`${base}...${head}`)
  const reviewer = reviewerChange(show(base, REVIEWER_MODULE), show(head, REVIEWER_MODULE))
  const evaluation = evaluateGuarded({ changedPaths, reviewer })
  const baseInputs = baseGateInputs({ base })
  const report = {
    base,
    head,
    changedPaths: changedPaths.length,
    ...evaluation,
    reviewer: { changed: reviewer.changed, readable: reviewer.readable },
    baseInputs: {
      allowlistFingerprint:
        baseInputs.allowlistText === null ? null : allowlistFingerprint(baseInputs.allowlistText),
      gateInputs: baseInputs.gateInputs,
      problems: baseInputs.problems
    }
  }
  console.log(JSON.stringify(report, null, 2))
  process.exit(evaluation.problems.length ? 1 : 0)
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main()
}

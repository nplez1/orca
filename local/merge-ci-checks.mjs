#!/usr/bin/env node
// Is CI green for this head? A named set of checks, each present and each successful.
//
// Why a named set and not "whatever reported": with no check list "every reported check is green" is
// vacuously true, which merges a branch CI never looked at. Bot spec §9's merge gate refuses on the same
// grounds the base has to be proven green — an empty evidence set is not a passing one.
//
// Why this is its own module: it is the one part of the merge decision that reads a repository it does not
// own (`gh pr checks`), and the merge gate is at its line budget.

import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

/** The fork's own repository. Why pinned: this clone still has an `upstream` remote, so a bare `gh` can
 *  resolve PR n on someone else's repository and then read their checks and merge their branch. */
export const REPOSITORY = 'nplez1/orca'
/** The jobs `.github/workflows/fork-pr-gates.yml` reports, by the `name:` it gives each of them. */
export const DEFAULT_REQUIRED_CHECKS = [
  'fork-pr-gates: typecheck',
  'fork-pr-gates: changed lines',
  'fork-pr-gates: lint gate'
]
const GREEN_STATES = new Set(['success', 'pass', 'passed'])

function checkName(check) {
  return String(check?.name ?? '').trim()
}

function checkState(check) {
  return String(check?.state ?? check?.bucket ?? check?.conclusion ?? '').toLowerCase()
}

/** `Fork PR gates / lint` names a job by its workflow; a bare name names the job alone. */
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
  // Why the matrix suffix is stripped: `lint (macos)` is the same job as `lint`.
  const name = checkName(check).replace(/\s+\(.*\)$/, '')
  if (name !== wanted.name) {
    return false
  }
  return wanted.workflow === null || String(check?.workflow ?? '').trim() === wanted.workflow
}

/**
 * Why three separate refusals: they mean different things. Nothing reported at all (the workflow never ran,
 * or there is no pull request), a named check that never reported, and a check that reported anything but
 * success. A skipped or neutral required check is not a pass.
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

function safeJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

/**
 * The reported checks, or why they could not be read. Why a problem and not an empty list: a `gh` that failed
 * and a head nobody reported on both look like "no checks", and only one of them is a fact about CI.
 */
export function readChecks({ pr, checksFile, repo = REPOSITORY }) {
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
      // Why `workflow` is requested: a requirement may be written `Fork PR gates / lint`, and without the
      // workflow field that spelling can never match anything.
      ['pr', 'checks', String(pr), '--repo', repo, '--json', 'name,state,bucket,link,workflow'],
      { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }
    )
    return { checks: JSON.parse(out), problem: null }
  } catch (error) {
    return {
      checks: [],
      problem: `\`gh pr checks ${String(pr)} --repo ${repo}\` could not be read: ${String(error?.message ?? error).split('\n')[0]}`
    }
  }
}

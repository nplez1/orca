/**
 * The gate half of the history index: every unit and lint verdict this clone recorded, and the
 * known-red allowlist that decides what a red in them is allowed to mean.
 *
 * Why it is separate: a verdict is a claim about a revision, so it is read back with its exit code
 * intact — a record without one is unreadable rather than passing — and it is counted here, next to
 * the lint markers and the allowlist it is judged against, rather than beside the run shapes it has
 * nothing in common with.
 */
import { bump, percentile, text } from './history-sources.mjs'

/* ------------------------------------------------------------------ gate history */

export function unitGateRecord(verdict) {
  const counts = verdict?.counts ?? {}
  return {
    revision: text(verdict?.revision),
    clean: verdict?.clean === true,
    // Why the raw value: `Number(null)`, `Number('')` and `Number(false)` are all 0, so coercing first
    // turned a verdict file with no exit code into a PASS. Only an integer that was written is one.
    exitCode: Number.isInteger(verdict?.exitCode) ? verdict.exitCode : null,
    passed: Number(counts.passed) || 0,
    failed: Number(counts.failed) || 0,
    known: Number(counts.known) || 0,
    unexpected: Array.isArray(verdict?.unexpected) ? verdict.unexpected.length : 0,
    flaky: Array.isArray(verdict?.flaky) ? verdict.flaky.length : 0,
    unhandledBlocking: Array.isArray(verdict?.unhandled?.blocking)
      ? verdict.unhandled.blocking.length
      : 0,
    elapsedMs: Number(verdict?.elapsedMs) || 0,
    recordedAt: text(verdict?.recordedAt),
    partial: verdict?.filtered === true
  }
}

export function lintGateRecord(marker) {
  return {
    revision: text(marker?.revision),
    allPassed: marker?.allPassed === true,
    failed: Array.isArray(marker?.failed) ? marker.failed : [],
    // Why this and not `failed`: a marker is only written for a PASS, so `allPassed: false` never
    // appears — the red steps it tolerated are the history that exists.
    knownRedSteps: Array.isArray(marker?.knownRedSteps) ? marker.knownRedSteps : [],
    steps: Array.isArray(marker?.steps) ? marker.steps.length : 0,
    recordedAt: text(marker?.recordedAt)
  }
}

/** The allowlist as history: which classes this machine tolerates, and who owns each. */
export function knownRedSummary(manifest) {
  const entries = Array.isArray(manifest?.entries) ? manifest.entries : []
  const byClass = {}
  const byOwner = {}
  let flaky = 0
  for (const entry of entries) {
    bump(byClass, text(entry?.class) ?? '(unclassified)')
    bump(byOwner, text(entry?.owner) ?? '(unowned)')
    if (entry?.flaky === true) {
      flaky += 1
    }
  }
  return {
    entries: entries.length,
    flaky,
    byClass,
    byOwner,
    unhandledErrors: Array.isArray(manifest?.unhandledErrors) ? manifest.unhandledErrors.length : 0,
    recordedAt: text(manifest?.recordedAt),
    observedRun: text(manifest?.observedRun),
    prunedSince: text(manifest?.prunedSince)
  }
}

export function aggregateGates({ unit = [], lint = [], knownRed = null } = {}) {
  const readable = unit.filter((record) => record.exitCode !== null)
  const unitFailed = readable.filter((record) => record.exitCode !== 0)
  const lintTolerated = lint.reduce((sum, record) => sum + record.knownRedSteps.length, 0)
  return {
    unit: {
      verdicts: readable.length,
      unreadable: unit.length - readable.length,
      passed: readable.length - unitFailed.length,
      failed: unitFailed.length,
      partial: readable.filter((record) => record.partial).length,
      knownAllowlisted: readable.reduce((sum, record) => sum + record.known, 0),
      flakyReruns: readable.reduce((sum, record) => sum + record.flaky, 0),
      medianMs: percentile(
        readable.map((record) => record.elapsedMs).filter((value) => value > 0),
        0.5
      ),
      records: readable
    },
    lint: {
      verdicts: lint.length,
      knownRedSteps: lintTolerated,
      records: lint
    },
    knownRed
  }
}

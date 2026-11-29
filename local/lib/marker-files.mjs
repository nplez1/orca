// The two JSON shapes the loop's scripts read: marker files, and the CLI's own envelope.
//
// Why a module this small: `deadline-scan` runs on a `*/2` ticker and must not drag the gate-verdict chain
// in behind it, while `loop-step` legitimately needs that chain. Two copies of "a marker that cannot be
// parsed is absent, except a brake, which is on" would be two chances to read a hold as off.

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export function markerPath(dir, ...parts) {
  return join(dir, ...parts)
}

export function readJson(path) {
  if (!existsSync(path)) {
    return null
  }
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

/**
 * `orca-np <command> --json` answers `{ ok, result }`, and a refusal is `ok: false` with exit 0 or 1 — so a
 * reader that only looks for its payload reads a refused call as an empty board. It throws instead: a
 * failed read is a finding (§3 fact 5), never "no items".
 */
export function unwrapCliResult(value) {
  if (!value || typeof value !== 'object' || !('ok' in value)) {
    return value
  }
  if (value.ok === false) {
    throw new Error(value.error?.message ?? value.error?.code ?? 'the command was refused')
  }
  return value.result ?? value
}

/**
 * A hold is on unless the file explicitly says otherwise: `{}`, `null`, a truncated write and
 * `{"held":"true"}` all read as held, because the safe reading of an ambiguous brake is the brake.
 */
export function readHold(path) {
  if (!existsSync(path)) {
    return false
  }
  try {
    return JSON.parse(readFileSync(path, 'utf8'))?.held !== false
  } catch {
    return true
  }
}

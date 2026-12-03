// The `dispatch-guard` CLI: parse, act, report. Kept apart from the store so the store stays a store and
// either half fits in a reader's head — the entry point (`local/dispatch-guard.mjs`) re-exports `main`.
//
// The exit contract is written once here because it is the part a caller can get wrong silently:
//
//   0  claimed, renewed, released, or refused-with-a-report — i.e. anything there was to say
//   2  usage: a bad command line, which no automation produces
//   3  nothing to do: the race's loser, a healthy poll, a release with no claim
//   1  a failure *outside* `--precheck` only, so a human running this by hand sees it
//
// §3 fact 5 is why `--precheck` exists and why it is opt-in: a precheck passes only on exit 0 and treats
// every other exit as `skipped_precheck`, which looks exactly like "nothing to do". Under `--precheck` a
// failure therefore mails its own finding and exits 0, and every completed run stamps a heartbeat so
// "passed" and "never ran" stay distinguishable. The label-event path is not a precheck, and there exit 1
// is the honest answer.
import { spawnSync } from 'node:child_process'
import { closeSync, mkdirSync, openSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { readHold, resolveStateRoot, setHold, stampHeartbeat } from './bot-state.mjs'
import {
  DEFAULT_LEASE_MINUTES,
  DISPATCH_CAPS,
  STARTS_WINDOW_MS,
  fillSpawnCommand,
  refusalReport,
  startsSince
} from './dispatch-policy.mjs'
import {
  claimIssue,
  DEFAULT_REPO,
  guardDir,
  ledgerPath,
  liveClaimRecords,
  readLedger,
  releaseClaim,
  renewClaim
} from './dispatch-store.mjs'
import { deliverFinding } from '../finding-ack.mjs'

const HEARTBEAT_SCRIPT = 'dispatch-guard'

function parse(argv) {
  const options = {
    verb: argv[0] ?? 'claim',
    issue: null,
    repo: DEFAULT_REPO,
    labels: [],
    title: null,
    bodyFile: null,
    eventId: '',
    leaseMinutes: null,
    newEvent: false,
    spawnCmd: '',
    claimId: '',
    outcome: 'done',
    reason: '',
    by: '',
    root: '',
    json: false,
    noMail: false,
    precheck: false,
    orcaBin: 'orca-np',
    to: 'bot:workflow-monitor'
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const value = () => argv[(index += 1)]
    if (arg === '--issue') {
      options.issue = Number(value())
    } else if (arg === '--repo') {
      options.repo = value()
    } else if (arg === '--label') {
      options.labels.push(value())
    } else if (arg === '--title') {
      options.title = value()
    } else if (arg === '--body-file') {
      options.bodyFile = value()
    } else if (arg === '--event-id') {
      options.eventId = value()
    } else if (arg === '--lease-minutes') {
      options.leaseMinutes = Number(value())
    } else if (arg === '--new-event') {
      options.newEvent = true
    } else if (arg === '--spawn-cmd') {
      options.spawnCmd = value()
    } else if (arg === '--claim-id') {
      options.claimId = value()
    } else if (arg === '--outcome') {
      options.outcome = value()
    } else if (arg === '--reason') {
      options.reason = value()
    } else if (arg === '--by') {
      options.by = value()
    } else if (arg === '--state-root') {
      options.root = value()
    } else if (arg === '--orca-bin') {
      options.orcaBin = value()
    } else if (arg === '--to') {
      options.to = value()
    } else if (arg === '--json') {
      options.json = true
    } else if (arg === '--no-mail') {
      options.noMail = true
    } else if (arg === '--precheck') {
      options.precheck = true
    } else if (index === 0) {
      continue
    } else {
      throw new Error(`unknown argument: ${arg}`)
    }
  }
  return options
}

function readBody(bodyFile) {
  if (!bodyFile) {
    return null
  }
  if (bodyFile === '-') {
    return readFileSync(0, 'utf8')
  }
  return readFileSync(resolve(bodyFile), 'utf8')
}

function requireIssue(options) {
  if (!Number.isInteger(options.issue) || options.issue <= 0) {
    throw new Error(`${options.verb} needs --issue <number>`)
  }
  if (options.leaseMinutes !== null && !(options.leaseMinutes > 0)) {
    throw new Error('--lease-minutes must be a positive number; a zero lease excludes nobody')
  }
}

/** Every report leaves through here, so a finding is never built on one path and forgotten on another. */
function sendReport(options, root, finding) {
  if (options.noMail || !finding) {
    return { key: finding ? null : undefined, action: 'skip', reason: 'no-mail', delivered: false }
  }
  return deliverFinding(finding, { root, program: options.orcaBin, to: options.to })
}

function negativeExit(delivered, options) {
  if (delivered?.delivered === false && delivered.error) {
    // The channel broke. Under a precheck this still exits 0 (§3 fact 5) — the heartbeat and the mail
    // failure are what an operator has; outside one, 1 is the honest answer.
    return options.precheck ? 0 : 1
  }
  return 0
}

function writeTemplate(root, claimId, template) {
  const path = join(guardDir(root), 'templates', `${claimId}.md`)
  mkdirSync(join(guardDir(root), 'templates'), { recursive: true })
  writeFileSync(path, template)
  return path
}

function spawnWorker(options, root, result, templatePath) {
  if (options.spawnCmd) {
    // Re-read the brake: a hold set while the claim was being decided must stop the spawn, not arrive one
    // worker too late. The release is `hold`, not a terminal outcome — no worker ever ran, so the issue must
    // stay dispatchable once the brake comes off.
    if (readHold(root)) {
      releaseClaim({
        root,
        repo: options.repo,
        issue: options.issue,
        claimId: result.claim.claimId,
        outcome: 'hold'
      })
      return { spawned: null, held: true, templatePath }
    }
    const command = fillSpawnCommand(options.spawnCmd, {
      template: templatePath,
      issue: options.issue,
      claimId: result.claim.claimId
    })
    // Output goes to a file, not a pipe: a command that backgrounds the worker would otherwise leave
    // `spawnSync` waiting on an open descriptor, and a chatty one would hit `maxBuffer` and read as a failed
    // spawn while the worker is running.
    const outputPath = join(guardDir(root), 'spawn', `${result.claim.claimId}.log`)
    mkdirSync(join(guardDir(root), 'spawn'), { recursive: true })
    const fd = openSync(outputPath, 'a')
    let spawn
    try {
      spawn = spawnSync(command, { shell: true, encoding: 'utf8', stdio: ['ignore', fd, fd] })
    } finally {
      closeSync(fd)
    }
    return {
      spawned: {
        command,
        status: spawn.status,
        error: spawn.error?.message ?? null,
        outputPath
      },
      held: false,
      templatePath
    }
  }
  return { spawned: null, held: false, templatePath }
}

function runClaim(options) {
  requireIssue(options)
  const root = resolveStateRoot(options.root)
  const result = claimIssue({
    root,
    repo: options.repo,
    issue: options.issue,
    labels: options.labels,
    title: options.title,
    body: readBody(options.bodyFile),
    eventId: options.eventId,
    leaseMinutes: options.leaseMinutes ?? DEFAULT_LEASE_MINUTES,
    newEvent: options.newEvent
  })

  if (result.action === 'nothing') {
    emit(options, { ...result, claimed: false })
    return 3
  }

  if (result.action === 'refuse') {
    const finding = refusalReport(result.reason, {
      issue: options.issue,
      caps: result.caps ?? DISPATCH_CAPS,
      measured: result.measured ?? {}
    })
    const delivered = sendReport(options, root, finding)
    emit(options, { ...result, claimed: false, finding, delivered })
    return negativeExit(delivered, options)
  }

  const { spawned, held, templatePath } = spawnWorker(
    options,
    root,
    result,
    writeTemplate(root, result.claim.claimId, result.template)
  )
  if (held) {
    const finding = refusalReport('held', {
      issue: options.issue,
      caps: result.caps,
      measured: result.measured
    })
    const delivered = sendReport(options, root, finding)
    emit(options, { ...result, claimed: false, reason: 'held', finding, delivered, templatePath })
    return negativeExit(delivered, options)
  }
  if (spawned && spawned.status !== 0) {
    // The claim stays live: the lease is what turns a failed spawn into a retry, and releasing it would let
    // the next tick start a second worker for the same turn. The key carries the claim id, so a later failure
    // of the same issue is its own finding instead of a key an earlier ack silenced.
    const failed = {
      kind: 'dispatch:spawn-failed',
      subject: `issue-${options.issue}-${result.claim.claimId}`,
      summary: `The worker for issue #${options.issue} did not start (exit ${spawned.status}).`,
      evidence: {
        issue: options.issue,
        claimId: result.claim.claimId,
        command: spawned.command,
        status: spawned.status,
        error: spawned.error,
        outputPath: spawned.outputPath,
        options: [{ label: 'retry the dispatch', action: 'claim' }]
      }
    }
    const delivered = sendReport(options, root, failed)
    emit(options, { ...result, claimed: true, templatePath, spawned, finding: failed, delivered })
    return negativeExit(delivered, options) || (options.precheck ? 0 : 1)
  }
  emit(options, { ...result, claimed: true, templatePath, spawned })
  return 0
}

function runRenew(options) {
  requireIssue(options)
  const root = resolveStateRoot(options.root)
  const result = renewClaim({
    root,
    repo: options.repo,
    issue: options.issue,
    claimId: options.claimId,
    leaseMinutes: options.leaseMinutes
  })
  emit(options, result)
  return result.action === 'renewed' ? 0 : 3
}

function runRelease(options) {
  requireIssue(options)
  const root = resolveStateRoot(options.root)
  const result = releaseClaim({
    root,
    repo: options.repo,
    issue: options.issue,
    claimId: options.claimId,
    outcome: options.outcome
  })
  emit(options, result)
  return result.action === 'released' ? 0 : 3
}

function runStatus(options) {
  const root = resolveStateRoot(options.root)
  const now = Date.now()
  const claims = liveClaimRecords(root, now)
  const ledger = readLedger(root)
  const hold = readHold(root)
  const turns = new Map()
  for (const row of ledger) {
    if (row.release !== true) {
      turns.set(row.issue, (turns.get(row.issue) ?? 0) + 1)
    }
  }
  const status = {
    root,
    hold,
    caps: DISPATCH_CAPS,
    liveClaims: claims.map((claim) => ({
      issue: claim.issue,
      claimId: claim.claimId,
      disposition: claim.disposition,
      leaseExpiresAt: claim.leaseExpiresAt
    })),
    turnsByIssue: Object.fromEntries(turns),
    startsToday: startsSince(ledger, now - STARTS_WINDOW_MS),
    ledgerPath: ledgerPath(root)
  }
  if (options.json) {
    console.log(JSON.stringify(status, null, 2))
    return 0
  }
  console.log(`state: ${status.root}`)
  console.log(
    hold ? `HELD by ${hold.by || 'unknown'}: ${hold.reason || 'no reason given'}` : 'hold: not set'
  )
  console.log(
    `workers: ${status.liveClaims.length}/${DISPATCH_CAPS.concurrent} running, ${status.startsToday}/${DISPATCH_CAPS.startsPerDay} starts in the last 24h`
  )
  for (const claim of status.liveClaims) {
    console.log(
      `  #${claim.issue} ${claim.disposition} ${claim.claimId} until ${claim.leaseExpiresAt}`
    )
  }
  return 0
}

function runHold(options) {
  const root = resolveStateRoot(options.root)
  setHold(root, { held: true, reason: options.reason, by: options.by })
  emit(options, { action: 'held', hold: readHold(root) })
  return 0
}

function runReleaseHold(options) {
  const root = resolveStateRoot(options.root)
  setHold(root, { held: false, reason: options.reason, by: options.by })
  emit(options, { action: 'released-hold' })
  return 0
}

function emit(options, payload) {
  if (options.json) {
    console.log(JSON.stringify(payload, null, 2))
    return
  }
  if (payload.claimed) {
    console.log(
      `claimed issue #${payload.claim.issue} as ${payload.disposition}: ${payload.claim.claimId}`
    )
    console.log(
      `lease expires ${payload.claim.leaseExpiresAt}; template at ${payload.templatePath}`
    )
    if (payload.spawned) {
      console.log(`spawned: ${payload.spawned.command} (exit ${payload.spawned.status})`)
    }
    console.log('')
    console.log(payload.template)
    return
  }
  if (payload.action === 'renewed') {
    console.log(`renewed ${payload.claim.claimId} until ${payload.claim.leaseExpiresAt}`)
    return
  }
  if (payload.action === 'released') {
    console.log(`released issue #${payload.claim.issue} (${payload.claim.claimId})`)
    return
  }
  const detail = payload.measured ? ` (${JSON.stringify(payload.measured)})` : ''
  console.log(
    `${payload.action === 'refuse' ? 'refused' : 'nothing to do'}: ${payload.reason}${detail}`
  )
  if (payload.finding) {
    const sent = payload.delivered?.delivered
      ? 'sent'
      : `not sent (${payload.delivered?.reason ?? 'no-mail'})`
    console.log(`${payload.finding.kind} about ${payload.finding.subject}: ${sent}`)
  }
}

/**
 * One run, one heartbeat, whatever happened — §3 fact 5 reads "every completed precheck stamps", so the
 * stamp is written on the way out rather than by the success path only.
 */
function withHeartbeat(options, run) {
  const root = resolveStateRoot(options.root)
  try {
    const code = run(root)
    // `ok` is about the run, not about the exit code: a channel that could not deliver is not healthy.
    stampQuietly(root, { ok: code === 0 || code === 3, detail: `${options.verb}:${code}` })
    return code
  } catch (error) {
    stampQuietly(root, { ok: false, detail: error.message ?? String(error) })
    throw error
  }
}

/** A heartbeat that cannot be written must never mask the failure it was recording. */
function stampQuietly(root, { ok, detail }) {
  try {
    stampHeartbeat(root, { script: HEARTBEAT_SCRIPT, ok, detail })
  } catch (error) {
    console.error(`dispatch-guard: could not stamp the heartbeat: ${error.message ?? error}`)
  }
}

export function main(argv) {
  const options = parse(argv)
  const verbs = {
    claim: runClaim,
    renew: runRenew,
    release: runRelease,
    hold: runHold,
    'release-hold': runReleaseHold,
    status: runStatus
  }
  const run = verbs[options.verb]
  if (!run) {
    throw new Error(`unknown verb: ${options.verb}`)
  }
  return withHeartbeat(options, () => run(options))
}

/** The script's own entry, so a runtime failure mails a finding instead of vanishing into exit 2. */
export function runCli(argv) {
  let options
  try {
    options = parse(argv)
  } catch (error) {
    console.error(`dispatch-guard: ${error.message ?? error}`)
    return 2
  }
  try {
    return main(argv)
  } catch (error) {
    const root = resolveStateRoot(options.root)
    // The error *is* the finding (§3 fact 5): a report that says only "it failed" leaves the monitor with
    // nothing to act on.
    const finding = refusalReport('error', {
      issue: options.issue ?? 0,
      measured: { error: error.message ?? String(error), verb: options.verb }
    })
    if (!options.noMail && finding) {
      try {
        deliverFinding(finding, { root, program: options.orcaBin, to: options.to })
      } catch (mailError) {
        console.error(`dispatch-guard: could not deliver the error finding: ${mailError.message}`)
      }
    }
    console.error(`dispatch-guard: ${error.message ?? error}`)
    // A usage error stays 2 even under a precheck: no automation produces one, so it is a bug, not weather.
    return error.code === 'USAGE' ||
      /unknown (argument|verb)|needs --|must be positive/.test(error.message ?? '')
      ? 2
      : options.precheck
        ? 0
        : 1
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = runCli(process.argv.slice(2))
}

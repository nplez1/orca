#!/usr/bin/env node
/**
 * `dispatch-guard` — who may dispatch this issue, and only once.
 *
 * Why this is a script and not something a monitor remembers to do: two paths dispatch the same issue.
 * The label event fires immediately; the `auto-issues` poll backstops a delivery the local webhook route
 * lost (§3 fact 8, which never replays). Both read the same board, so a poll that runs while the event is
 * being handled sees an unclaimed issue twice, and the cost of losing that race is a second worker on the
 * same branch — a SHOULD-FIX in the review corpus ("the label route bypassing the precheck and racing the
 * tick"). Only an atomic claim makes "one dispatcher" true rather than likely, so the claim is a file
 * created exclusively under a mutex, and everything a dispatch depends on is decided inside that mutex.
 *
 * What it owns, and why each piece is here instead of in a bot's turn:
 *
 *   - **the claim and its lease.** A worker that dies cannot report its own death, so a claim is a
 *     lease: it expires, and the item becomes dispatchable again. A lock that had to be deleted would
 *     strand the issue exactly when nothing was left to delete it.
 *   - **the three caps of §10** — 2 concurrent workers, 8 turns per item, 10 worker starts per day.
 *     These are spend caps, not policy: 20 labels were 20 workers plus Opus rounds. A cap hit is stop
 *     cause 4 ("budget exhausted"), so the refusal carries the same evidence-and-options shape.
 *   - **the snapshotted body.** The body is snapshotted here, at labelling, and the template is rendered
 *     from the snapshot — never from a body the caller re-read later. A later edit needs a new snapshot
 *     and a new label event (§5, §4a rule 4), so untrusted issue text cannot change an auto-merged work
 *     spec after the fact.
 *   - **the provenance refusal.** An issue the pipeline itself filed carries a stamp, and a stamped issue
 *     may not ask for `auto`. Agents share the owner's `gh` identity, so "the owner labelled it" proves
 *     nothing; the stamp is what proves the issue came from the pipeline (§5). The `canary` issue is the
 *     one exemption, because it exists to prove the chain works.
 *   - **the global hold.** One flag, read here and by `loop-step` and `merge-if-ready`, set by Hermes.
 *     Pausing a bot cannot stop a botless script, so the brake has to be data the scripts read.
 *
 * What it deliberately does not do: write an item (`Only a bot writes items` — §3 fact 1), ask a question
 * (§3 fact 4, a script's reply is refused), or invent `worker-start` flags. It claims, caps, snapshots and
 * renders the template. The spawn is the caller's one documented line, or `--spawn-cmd` when the caller
 * wants this process to run it once the claim is durable.
 *
 *   node local/dispatch-guard.mjs claim --issue 42 --label agent:auto --body-file body.md
 *   node local/dispatch-guard.mjs claim --issue 42 --label agent:auto --body-file - < body.md
 *   node local/dispatch-guard.mjs claim --issue 42 --label agent:auto --body-file body.md --new-event
 *   node local/dispatch-guard.mjs claim ... --spawn-cmd 'orca orchestration worker-start --spec-file {template} --item {issue}'
 *   node local/dispatch-guard.mjs release --issue 42 --outcome done
 *   node local/dispatch-guard.mjs hold --reason "release in flight" --by Hermes
 *   node local/dispatch-guard.mjs release-hold
 *   node local/dispatch-guard.mjs status [--json]
 *
 * Exit: 0 claimed, or refused with a report delivered; 2 usage; 3 nothing to do (the race's loser and a
 * healthy poll both exit here — §9 "silence is the healthy output"); 1 the report could not be delivered,
 * which is loud on purpose: a refusal that reads as silence is how a broken lane looks healthy.
 */
import { spawnSync } from 'node:child_process'
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  leaseExpiresAt,
  leaseLiveAt,
  listRecords,
  readHold,
  readRecord,
  removeRecord,
  resolveStateRoot,
  setHold,
  withLock,
  writeRecord
} from './lib/bot-state.mjs'
import { deliverFinding } from './finding-ack.mjs'
import {
  DEFAULT_LEASE_MINUTES,
  DISPATCH_CAPS,
  STARTS_WINDOW_MS,
  bodyDigest,
  decideDispatch,
  dispatchTemplate,
  dispositionFor,
  isPipelineStamped,
  refusalReport,
  startsSince,
  turnsTaken
} from './lib/dispatch-policy.mjs'

// The policy is re-exported rather than duplicated: callers (`loop-step`, the ticker, the tests) import
// one module for the script, and there is still exactly one definition of the §10 numbers.
export {
  CANARY_LABEL,
  DEFAULT_LEASE_MINUTES,
  DISPATCH_CAPS,
  DISPOSITION_LABELS,
  PIPELINE_STAMP,
  STARTS_WINDOW_MS,
  bodyDigest,
  decideDispatch,
  dispatchTemplate,
  dispositionFor,
  fillSpawnCommand,
  isPipelineStamped,
  refusalReport,
  startsSince,
  turnsTaken
} from './lib/dispatch-policy.mjs'

// --- the store -------------------------------------------------------------------------------------

export function guardDir(root) {
  return join(root, 'dispatch-guard')
}

export function claimPath(root, issue) {
  return join(guardDir(root), 'claims', `${issue}.json`)
}

export function snapshotPath(root, issue) {
  return join(guardDir(root), 'snapshots', `${issue}.json`)
}

export function ledgerPath(root) {
  return join(guardDir(root), 'starts.jsonl')
}

export function liveClaimRecords(root, now) {
  return listRecords(join(guardDir(root), 'claims'))
    .map((path) => readRecord(path))
    .filter((record) => record && leaseLiveAt(record, now))
}

export function readLedger(root) {
  let text
  try {
    text = readFileSync(ledgerPath(root), 'utf8')
  } catch {
    return []
  }
  return text
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => {
      try {
        return JSON.parse(line)
      } catch {
        return null
      }
    })
    .filter(Boolean)
}

function appendLedger(root, row) {
  mkdirSync(guardDir(root), { recursive: true })
  appendFileSync(ledgerPath(root), `${JSON.stringify(row)}\n`)
}

/**
 * The snapshot is taken once per labelling event and never re-taken without `--new-event`: that is what
 * makes an edit after the fact harmless. It records the labels as well as the body, because the
 * disposition was decided at labelling too (§5: written down before work starts).
 */
function resolveSnapshot({ root, issue, body, labels, disposition, eventId, newEvent, now }) {
  const path = snapshotPath(root, issue)
  const stored = readRecord(path)
  if (!body) {
    return { snapshot: stored, problem: stored ? null : 'no-body' }
  }
  const candidate = {
    issue,
    body,
    digest: bodyDigest(body),
    labels,
    disposition,
    eventId,
    takenAt: new Date(now).toISOString()
  }
  if (!stored) {
    return { snapshot: writeRecord(path, candidate), problem: null }
  }
  const sameText = stored.digest === candidate.digest
  const sameDisposition = stored.disposition === candidate.disposition
  if (sameText && sameDisposition) {
    return { snapshot: stored, problem: null }
  }
  if (!newEvent) {
    return { snapshot: stored, problem: 'snapshot-changed' }
  }
  return { snapshot: writeRecord(path, candidate), problem: null }
}

export function claimIssue({
  root,
  issue,
  labels = [],
  title = '',
  body = null,
  eventId = '',
  now = Date.now(),
  leaseMinutes = DEFAULT_LEASE_MINUTES,
  newEvent = false,
  caps = DISPATCH_CAPS
} = {}) {
  return withLock(join(guardDir(root), 'mutex'), () => {
    const disposition = dispositionFor(labels)
    const stored = readRecord(snapshotPath(root, issue))
    // The stamp is checked against both the body in hand and the snapshotted one: a body edited between
    // filing and the poll is exactly the case the provenance check exists for.
    const stamped = isPipelineStamped(body) || isPipelineStamped(stored?.body)
    const hold = readHold(root)
    const claim = readRecord(claimPath(root, issue))
    const ledger = readLedger(root)
    const measured = {
      liveClaims: liveClaimRecords(root, now).length,
      turnsTaken: turnsTaken(ledger, issue),
      startsToday: startsSince(ledger, now - STARTS_WINDOW_MS),
      hold: hold ? { by: hold.by, reason: hold.reason, at: hold.at } : null
    }
    const decision = decideDispatch({
      labels,
      held: Boolean(hold),
      stamped,
      claim,
      liveClaims: measured.liveClaims,
      turnsTaken: measured.turnsTaken,
      startsToday: measured.startsToday,
      now,
      caps
    })
    if (decision.action !== 'claimed') {
      return { ...decision, disposition, measured, caps }
    }

    const { snapshot, problem } = resolveSnapshot({
      root,
      issue,
      body,
      labels,
      disposition,
      eventId,
      newEvent,
      now
    })
    if (problem) {
      return { action: 'refuse', reason: problem, disposition, measured, caps }
    }

    const attempt = (claim?.attempt ?? 0) + 1
    const claimId = `${issue}-${now}-${attempt}`
    const record = {
      issue,
      claimId,
      attempt,
      labels,
      disposition,
      title,
      snapshotDigest: snapshot.digest,
      snapshotTakenAt: snapshot.takenAt,
      claimedAt: new Date(now).toISOString(),
      leaseExpiresAt: leaseExpiresAt(now, leaseMinutes),
      leaseMinutes,
      history: [
        ...(claim?.history ?? []).slice(-9),
        ...(claim
          ? [
              {
                claimId: claim.claimId,
                claimedAt: claim.claimedAt,
                outcome: leaseLiveAt(claim, now) ? 'superseded' : 'lease-expired'
              }
            ]
          : [])
      ]
    }
    writeRecord(claimPath(root, issue), record)
    appendLedger(root, { issue, claimId, startedAt: record.claimedAt, disposition, attempt })
    return {
      action: 'claimed',
      reason: 'claimed',
      disposition,
      claim: record,
      snapshot,
      template: dispatchTemplate({ issue, title, snapshot, claimId }),
      measured,
      caps
    }
  })
}

export function releaseClaim({ root, issue, outcome = 'done', now = Date.now() } = {}) {
  return withLock(join(guardDir(root), 'mutex'), () => {
    const claim = readRecord(claimPath(root, issue))
    if (!claim) {
      return { action: 'nothing', reason: 'no-claim' }
    }
    removeRecord(claimPath(root, issue))
    appendLedger(root, {
      issue,
      claimId: claim.claimId,
      startedAt: claim.claimedAt,
      releasedAt: new Date(now).toISOString(),
      outcome,
      release: true
    })
    return { action: 'released', claim }
  })
}

// --- cli -------------------------------------------------------------------------------------------

function parse(argv) {
  const options = {
    verb: argv[0] ?? 'claim',
    issue: null,
    labels: [],
    title: '',
    bodyFile: null,
    eventId: '',
    leaseMinutes: DEFAULT_LEASE_MINUTES,
    newEvent: false,
    spawnCmd: '',
    outcome: 'done',
    reason: '',
    by: '',
    root: '',
    json: false,
    noMail: false,
    orcaBin: 'orca-np',
    to: 'bot:workflow-monitor'
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const value = () => argv[(index += 1)]
    if (index === 0) {
      continue
    } else if (arg === '--issue') {
      options.issue = Number(value())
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

function writeTemplate(root, claimId, template) {
  const path = join(guardDir(root), 'templates', `${claimId}.md`)
  mkdirSync(join(guardDir(root), 'templates'), { recursive: true })
  writeFileSync(path, template)
  return path
}

function runClaim(options) {
  if (!Number.isInteger(options.issue) || options.issue <= 0) {
    throw new Error('claim needs --issue <number>')
  }
  const root = resolveStateRoot(options.root)
  const result = claimIssue({
    root,
    issue: options.issue,
    labels: options.labels,
    title: options.title,
    body: readBody(options.bodyFile),
    eventId: options.eventId,
    leaseMinutes: options.leaseMinutes,
    newEvent: options.newEvent
  })

  if (result.action === 'nothing') {
    // The race's loser and a healthy poll are the same answer, and neither is worth a wake.
    report(options, { ...result, claimed: false })
    return 3
  }

  if (result.action === 'refuse') {
    const finding = refusalReport(result.reason, {
      issue: options.issue,
      caps: result.caps ?? DISPATCH_CAPS,
      measured: result.measured ?? {}
    })
    const delivered = finding ? sendReport(options, root, finding) : null
    report(options, { ...result, claimed: false, finding, delivered })
    return delivered && delivered.delivered === false && delivered.error ? 1 : 0
  }

  const templatePath = writeTemplate(root, result.claim.claimId, result.template)
  let spawned = null
  if (options.spawnCmd) {
    const command = fillSpawnCommand(options.spawnCmd, {
      template: templatePath,
      issue: options.issue,
      claimId: result.claim.claimId
    })
    const spawn = spawnSync(command, { shell: true, encoding: 'utf8', stdio: 'inherit' })
    spawned = { command, status: spawn.status, error: spawn.error?.message ?? null }
    if (spawn.status !== 0) {
      // The claim stays live on purpose: the lease is what turns a failed spawn into a retry, and a
      // release here would let the next tick start a second worker for the same turn.
      report(options, { ...result, claimed: true, templatePath, spawned })
      return 1
    }
  }
  report(options, { ...result, claimed: true, templatePath, spawned })
  return 0
}

function sendReport(options, root, finding) {
  if (options.noMail) {
    return { key: null, action: 'skip', reason: 'no-mail', delivered: false }
  }
  // The dedupe key, the lease and the backoff are `finding-ack`'s, so a refusal is mailed on the same
  // schedule as every other finding rather than growing a second outbox here.
  return deliverFinding(finding, { root, program: options.orcaBin, to: options.to })
}

function report(options, payload) {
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
    console.log('')
    console.log(payload.template)
    return
  }
  if (payload.claim && payload.reason === 'already-claimed') {
    console.log(
      `nothing to do: issue #${options.issue} is already claimed by ${payload.claim.claimId}`
    )
    return
  }
  const detail = payload.measured ? ` (${JSON.stringify(payload.measured)})` : ''
  console.log(`${payload.action === 'refuse' ? 'refused' : 'skipped'}: ${payload.reason}${detail}`)
  if (payload.finding) {
    const sent = payload.delivered?.delivered
      ? 'sent'
      : `not sent (${payload.delivered?.reason ?? 'no-mail'})`
    console.log(`${payload.finding.kind} about ${payload.finding.subject}: ${sent}`)
  }
}

function runRelease(options) {
  const root = resolveStateRoot(options.root)
  const result = releaseClaim({ root, issue: options.issue, outcome: options.outcome })
  if (result.action === 'nothing') {
    console.log(`nothing to do: issue #${options.issue} holds no claim`)
    return 3
  }
  console.log(`released issue #${options.issue} (${result.claim.claimId})`)
  return 0
}

function runStatus(options) {
  const root = resolveStateRoot(options.root)
  const now = Date.now()
  const claims = liveClaimRecords(root, now)
  const ledger = readLedger(root)
  const hold = readHold(root)
  const turns = new Map()
  for (const row of ledger) {
    if (row.release === true) {
      continue
    }
    turns.set(row.issue, (turns.get(row.issue) ?? 0) + 1)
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
    startsToday: startsSince(ledger, now - STARTS_WINDOW_MS)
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
  console.log(`hold set${options.reason ? `: ${options.reason}` : ''}`)
  return 0
}

function runReleaseHold(options) {
  const root = resolveStateRoot(options.root)
  setHold(root, { held: false, reason: options.reason, by: options.by })
  console.log('hold released')
  return 0
}

export function main(argv) {
  const options = parse(argv)
  switch (options.verb) {
    case 'claim':
      return runClaim(options)
    case 'release':
      return runRelease(options)
    case 'hold':
      return runHold(options)
    case 'release-hold':
      return runReleaseHold(options)
    case 'status':
      return runStatus(options)
    default:
      throw new Error(`unknown verb: ${options.verb}`)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    process.exitCode = main(process.argv.slice(2))
  } catch (error) {
    console.error(`dispatch-guard: ${error.message ?? error}`)
    process.exitCode = 2
  }
}

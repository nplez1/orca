// The claim store: one claim per issue, the ledger the caps are counted from, and the finished marker that
// keeps a completed issue out of the next poll. Split from the CLI (`dispatch-guard-cli.mjs`) so that the state
// machine and the reporting can be read — and tested — separately.
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  appendLine,
  leaseExpiresAt,
  leaseLiveAt,
  leaseState,
  listRecords,
  newToken,
  readHold,
  readRecord,
  removeRecord,
  releaseLease,
  takeLease,
  withLock,
  writeRecord
} from './bot-state.mjs'
import {
  DEFAULT_LEASE_MINUTES,
  DISPATCH_CAPS,
  STARTS_WINDOW_MS,
  bodyDigest,
  decideDispatch,
  dispatchTemplate,
  dispositionFor,
  isPipelineStamped,
  normaliseBody,
  startsSince,
  turnsTaken
} from './dispatch-policy.mjs'

export function guardDir(root) {
  return join(root, 'dispatch-guard')
}

/**
 * The repo a claim belongs to, in a filename. Why: the guard arbitrates every `agent:auto` lane, and
 * `#5` exists in each of them — one flat `5.json` would let homelab's fifth issue hold or finish orca's.
 */
export const DEFAULT_REPO = 'nplez1/orca'

function repoDir(repo) {
  const held = String(repo ?? '').trim() || DEFAULT_REPO
  return held.toLowerCase().replaceAll(/[^a-z0-9.-]+/g, '-')
}

export function claimPath(root, issue, repo = DEFAULT_REPO) {
  return join(guardDir(root), 'claims', repoDir(repo), `${issue}.json`)
}

export function snapshotPath(root, issue, repo = DEFAULT_REPO) {
  return join(guardDir(root), 'snapshots', repoDir(repo), `${issue}.json`)
}

export function completedPath(root, issue, repo = DEFAULT_REPO) {
  return join(guardDir(root), 'completed', repoDir(repo), `${issue}.json`)
}

export function ledgerPath(root) {
  return join(guardDir(root), 'starts.jsonl')
}

export function mutexPath(root) {
  return join(guardDir(root), 'mutex')
}

/** Claims are leases, so a claim whose worker died stops counting against the concurrency cap. */
export function liveClaimRecords(root, now) {
  return listClaims(guardDir(root))
    .map((path) => readRecord(path))
    .filter((record) => record && leaseLiveAt(record, now))
}

/**
 * Every claim file, across repos. Why a walk: a claim lives under its repo's own directory now, so a flat
 * `readdir` would count zero and quietly disarm the concurrency cap.
 */
function listClaims(dir) {
  const claims = join(dir, 'claims')
  let names
  try {
    names = readdirSync(claims, { withFileTypes: true })
  } catch (error) {
    if (error.code === 'ENOENT') {
      return []
    }
    throw error
  }
  const paths = []
  for (const entry of names) {
    if (entry.isDirectory()) {
      paths.push(...listRecords(join(claims, entry.name)))
    } else if (entry.name.endsWith('.json')) {
      // A claim written before the repo namespace existed still counts against the cap.
      paths.push(join(claims, entry.name))
    }
  }
  return paths
}

export function readLedger(root) {
  let text
  try {
    text = readFileSync(ledgerPath(root), 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') {
      return []
    }
    throw error
  }
  return text
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => {
      try {
        return JSON.parse(line)
      } catch {
        // Fail closed: an unreadable ledger line would otherwise reset both spend caps to zero.
        throw new Error(
          `${ledgerPath(root)} has a line that is not JSON; refusing to read it as no spend`
        )
      }
    })
    .filter(Boolean)
}

export function readCompleted(root, issue, repo = DEFAULT_REPO) {
  return readRecord(completedPath(root, issue, repo))
}

/**
 * The snapshot is taken once per labelling event and never re-taken without `--new-event`: that is what makes
 * a later edit harmless. `stamped` is sticky across a re-snapshot, because provenance is a property of who
 * filed the issue, not of the text at the moment it is read.
 *
 * A call carrying neither a body nor a title is not a labelling: it may reuse what is stored, but it must never
 * *write* a snapshot — otherwise an unlabelled claim freezes `disposition: null`, and a title-only poll freezes
 * an empty body as the spec.
 */
function resolveSnapshot({
  repo = DEFAULT_REPO,
  root,
  issue,
  body,
  title,
  labels,
  disposition,
  eventId,
  newEvent,
  now
}) {
  const path = snapshotPath(root, issue, repo)
  const stored = readRecord(path)
  const stamped = isPipelineStamped(body) || stored?.stamped === true
  if (body === null) {
    // A call with no body is never a labelling: it may reuse the stored snapshot, and it may not invent one.
    // A title alone is not a work spec, and a rewrite here would freeze the wrong text as the spec.
    if (!stored) {
      return { snapshot: null, problem: 'no-body', stamped }
    }
    const titleDiffers = title !== null && (stored.title ?? '') !== title
    const labelDiffers = disposition !== null && stored.disposition !== disposition
    const differs = titleDiffers || labelDiffers
    if (!differs) {
      return { snapshot: stored, problem: null, stamped }
    }
    // Only a labelling re-takes the snapshot: `releaseClaim` reads a newer `takenAt` as one and skips the
    // finished marker, so a title-only edit with no agent label would re-arm a completed issue.
    if (!newEvent || disposition === null) {
      return { snapshot: stored, problem: 'snapshot-changed', stamped }
    }
    // A new labelling may carry no body — an edit that only changed the label — so the snapshot is re-stamped
    // with the event's own disposition instead of the stored one. Left alone, the dispatch template went out
    // naming the label the issue just lost (`auto` for a re-label to `agent:pr`).
    return {
      snapshot: writeRecord(path, {
        ...stored,
        disposition,
        title: title ?? stored.title,
        labels,
        stamped,
        eventId,
        takenAt: new Date(now).toISOString()
      }),
      problem: null,
      stamped
    }
  }
  if (stored && disposition === null) {
    // No label in hand (a poll that lost its event) is not a re-label: keep the disposition of record.
    return { snapshot: stored, problem: null, stamped }
  }
  const text = normaliseBody(body ?? stored?.body ?? '')
  const candidate = {
    issue,
    body: text,
    digest: bodyDigest(text),
    title: title ?? stored?.title ?? '',
    labels,
    disposition,
    stamped,
    eventId,
    takenAt: new Date(now).toISOString()
  }
  if (!stored) {
    return { snapshot: writeRecord(path, candidate), problem: null, stamped }
  }
  const sameText = stored.digest === candidate.digest
  const sameDisposition = stored.disposition === candidate.disposition
  const sameTitle = (stored.title ?? '') === candidate.title
  if (sameText && sameDisposition && sameTitle) {
    if (stamped && stored.stamped !== true) {
      writeRecord(path, { ...stored, stamped: true })
    }
    return { snapshot: { ...stored, stamped }, problem: null, stamped }
  }
  if (!newEvent) {
    return { snapshot: stored, problem: 'snapshot-changed', stamped }
  }
  return { snapshot: writeRecord(path, candidate), problem: null, stamped }
}

export function claimIssue({
  root,
  repo = DEFAULT_REPO,
  issue,
  labels = [],
  title = null,
  body = null,
  eventId = '',
  now = Date.now(),
  leaseMinutes = DEFAULT_LEASE_MINUTES,
  newEvent = false,
  caps = DISPATCH_CAPS
} = {}) {
  return withLock(mutexPath(root), (handle) => {
    // Snapshot first, decide second. A cap refusal must still record the body it saw, or the poll's later
    // claim snapshots whatever the issue says by then — the exact edit the snapshot exists to stop.
    const claimedDisposition = dispositionFor(labels)
    const resolved = resolveSnapshot({
      repo,
      root,
      issue,
      body,
      title,
      labels,
      disposition: claimedDisposition,
      eventId,
      newEvent,
      now
    })
    const snapshot = resolved.snapshot
    // §5: the disposition of record is the *event's* — an empty label list is a poll that lost its event, so
    // only then does the snapshot's stand; a non-empty list with no agent label is a withdrawn one, and it
    // refuses rather than inheriting `auto`. Inheriting the snapshot over a label the event names read a
    // re-label to `agent:pr` as the stored `auto`: it dispatched the merged template and skipped the
    // stamped-auto refusal, which is judged on `pr-only`.
    const disposition =
      claimedDisposition ?? (labels.length > 0 ? null : (snapshot?.disposition ?? null))
    // A new label event is what re-arms a finished issue (§5), so it clears the marker before the decision —
    // a hold or a cap refusing this tick must not swallow the event. An event carrying no agent label is not
    // a labelling, so it re-arms nothing.
    if (newEvent && claimedDisposition !== null) {
      removeRecord(completedPath(root, issue, repo))
    }
    const completed = readRecord(completedPath(root, issue, repo))
    const hold = readHold(root)
    const claim = readRecord(claimPath(root, issue, repo))
    const ledger = readLedger(root)
    const measured = {
      liveClaims: liveClaimRecords(root, now).length,
      turnsTaken: turnsTaken(ledger, issue),
      startsToday: startsSince(ledger, now - STARTS_WINDOW_MS),
      hold: hold ? { by: hold.by, reason: hold.reason, at: hold.at } : null,
      stamped: resolved.stamped
    }
    const decision = decideDispatch({
      labels,
      disposition,
      held: Boolean(hold),
      stamped: resolved.stamped,
      completed,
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
    if (resolved.problem) {
      return { action: 'refuse', reason: resolved.problem, disposition, measured, caps }
    }
    if (!handle.held()) {
      // Displaced past the stale window: another guard holds the mutex, so this decision is stale.
      return { action: 'nothing', reason: 'mutex-displaced', disposition, measured, caps }
    }

    const attempt = (claim?.attempt ?? 0) + 1
    const claimId = `${issue}-${now}-${attempt}`
    const record = {
      issue,
      claimId,
      token: claimId,
      attempt,
      labels,
      disposition,
      title: snapshot.title,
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
    // `takeLease` is the claim's own exclusion test, independent of the mutex: an existing expired claim is
    // stolen only if it is the claim this caller judged dead.
    if (!takeLease(claimPath(root, issue, repo), record, { now })) {
      return { action: 'nothing', reason: 'already-claimed', disposition, measured, caps }
    }
    try {
      appendLine(ledgerPath(root), {
        issue,
        claimId,
        startedAt: record.claimedAt,
        disposition,
        attempt
      })
    } catch (error) {
      // No phantom claim without a spent turn, and no spent turn without a claim.
      releaseLease(claimPath(root, issue, repo), claimId)
      throw error
    }
    removeRecord(completedPath(root, issue, repo))
    return {
      action: 'claimed',
      reason: 'claimed',
      disposition,
      claim: record,
      snapshot,
      template: dispatchTemplate({ snapshot, claimId }),
      measured,
      caps
    }
  })
}

/**
 * A live worker's lease outlives its start: without this, a turn past `DEFAULT_LEASE_MINUTES` is re-dispatched
 * onto the same branch and stops counting against the concurrency cap at the same moment.
 */
export function renewClaim({
  root,
  repo = DEFAULT_REPO,
  issue,
  claimId = '',
  leaseMinutes = null,
  now = Date.now()
} = {}) {
  return withLock(mutexPath(root), () => {
    const claim = readRecord(claimPath(root, issue, repo))
    if (!claim || !leaseLiveAt(claim, now)) {
      return { action: 'nothing', reason: 'no-live-claim' }
    }
    if (claimId && claim.claimId !== claimId) {
      return { action: 'nothing', reason: 'stale-renew', claim }
    }
    // Renewed for the duration it was claimed with unless the caller says otherwise: a long worker should not
    // silently shorten its own lease and be re-dispatched.
    const minutes = leaseMinutes ?? claim.leaseMinutes ?? DEFAULT_LEASE_MINUTES
    const renewed = {
      ...claim,
      leaseExpiresAt: leaseExpiresAt(now, minutes),
      leaseMinutes: minutes
    }
    writeRecord(claimPath(root, issue, repo), renewed)
    return { action: 'renewed', claim: renewed }
  })
}

const TERMINAL_OUTCOMES = new Set(['done', 'abandoned'])

/**
 * Fenced by `claimId`: a worker whose lease expired and was picked up by another must not delete its
 * successor's claim. A terminal outcome leaves a marker, so the poll cannot dispatch the same snapshot twice —
 * only a new label event can (§5: a new snapshot needs a new event).
 */
export function releaseClaim({
  root,
  repo = DEFAULT_REPO,
  issue,
  claimId = '',
  outcome = 'done',
  now = Date.now()
} = {}) {
  return withLock(mutexPath(root), () => {
    const claim = readRecord(claimPath(root, issue, repo))
    if (!claim) {
      return { action: 'nothing', reason: 'no-claim' }
    }
    if (claimId && claim.claimId !== claimId) {
      return { action: 'nothing', reason: 'stale-release', claim }
    }
    releaseLease(claimPath(root, issue, repo), claim.claimId)
    appendLine(ledgerPath(root), {
      issue,
      claimId: claim.claimId,
      startedAt: claim.claimedAt,
      releasedAt: new Date(now).toISOString(),
      outcome,
      release: true
    })
    // A snapshot newer than this claim means a label event arrived while the turn ran. Marking the issue
    // finished would swallow it, because the event's own claim was refused `already-claimed`.
    const snapshot = readRecord(snapshotPath(root, issue, repo))
    const superseded = snapshot
      ? Date.parse(snapshot.takenAt) > Date.parse(claim.snapshotTakenAt)
      : false
    if (TERMINAL_OUTCOMES.has(outcome) && !superseded) {
      writeRecord(completedPath(root, issue, repo), {
        issue,
        claimId: claim.claimId,
        outcome,
        snapshotDigest: claim.snapshotDigest,
        at: new Date(now).toISOString()
      })
    }
    return { action: 'released', claim, superseded }
  })
}

export { leaseState, newToken }

#!/usr/bin/env node
/**
 * `finding-ack` — one dedupe key per finding type, a lease on the send, an ack on the recorded item.
 *
 * Two obvious designs are both wrong, and this is the middle one:
 *
 *   - **ack on send** loses a finding whose turn died between the mail and the work. The mail was the
 *     only copy, and the script has already decided never to send it again.
 *   - **ack on action** — the bot acks once it has *acted* — re-mails every tick. A persistent finding
 *     then costs 288 wakes a day, which is the review's finding 10 ("a persistent finding re-mails every
 *     tick — 288 turns a day").
 *
 * So the record has three pieces of state instead of one:
 *
 *   1. **a send lease** (`SEND_LEASE_MINUTES`) held only while a mail is in flight. Two producers on the
 *      same key cannot both mail in the same tick, and a sender that dies mid-mail holds the key for at
 *      most one lease rather than forever.
 *   2. **`sent`, unacked** — the record stays open until a bot has recorded the finding as an item and
 *      acks the key. Nothing is lost, because an unacked finding is eligible again.
 *   3. **exponential backoff** between sends of the same key. Eligibility is a timestamp on the record,
 *      not a counter in the caller, so a producer that restarts cannot re-mail early.
 *
 * The lease is what makes "ack on the recorded item" safe rather than merely slower: if the turn dies
 * before recording, the finding is re-sent after the backoff — at-least-once, deduped by the key — and if
 * it dies after sending but before recording, the same. The ack is never inferred; only a bot's turn
 * knows the item exists.
 *
 * Why the key is `kind:subject`: one key per *finding type*, so the third red gate on one issue is the
 * same finding and not three wakes, while a different kind of problem about the same subject stays its
 * own finding. `dispatch-guard`'s eight refusals are eight kinds for that reason.
 *
 * Why this cannot write the item itself: `Only a bot writes items` (§3 fact 1) — every recorded state
 * change is a bot turn. The script decides whether to mail; the bot decides what the finding means, files
 * the item, and acks the key. Mail is `--type status` (§3 fact 4): a script's reply is refused with
 * `terminal_not_found`, so it may never ask a question.
 *
 *   node local/finding-ack.mjs send --kind gate-red --subject pr-1234 --summary "gates red: lint" --evidence '{"step":"lint"}'
 *   node local/finding-ack.mjs ack --key gate-red:pr-1234 --item 57
 *   node local/finding-ack.mjs status [--json]
 *
 * Exit: 0 sent or acked; 3 nothing to send yet (backoff, in flight, or already acked — silence is the
 * healthy output); 1 the mail failed, which stays loud so a broken channel cannot look like quiet health.
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  createRecord,
  leaseExpiresAt,
  listRecords,
  readRecord,
  removeRecord,
  resolveStateRoot,
  takeLease,
  writeRecord
} from './lib/bot-state.mjs'

/**
 * Exponential backoff, doubling from 15 minutes to a daily ceiling: 15, 30, 60, 120, 240, 480, 960 then
 * 1440 for every later attempt. The ceiling is what keeps a genuinely persistent finding to one wake a
 * day instead of one a tick, which is the whole point of the middle design.
 */
export const BACKOFF = { baseMinutes: 15, factor: 2, ceilingMinutes: 24 * 60 }

/** Short: a mail is one spawn. Long enough to cover a slow `orca-np` start, short enough to retry. */
export const SEND_LEASE_MINUTES = 5

const MAIL_TIMEOUT_MS = 60_000

/** §3 fact 3: an automation's PATH has `orca-np`, not `orca`. §3 fact 4: a script's mail is a status. */
export const DEFAULT_ORCA_BIN = 'orca-np'
export const MAIL_TYPE = 'status'
/** One dispatcher (§2): every script's finding goes to the workflow monitor, who files it. */
export const DEFAULT_TO = 'bot:workflow-monitor'

// --- pure decisions --------------------------------------------------------------------------------

function slug(text) {
  return String(text ?? '')
    .trim()
    .toLowerCase()
    .replaceAll(/\s+/g, '-')
}

/** One key per finding type: `kind:subject`, so re-noticing the same thing is the same key. */
export function findingKey({ kind, subject } = {}) {
  if (!slug(kind) || !slug(subject)) {
    throw new Error('a finding needs a kind and a subject to have a dedupe key')
  }
  return `${slug(kind)}:${slug(subject)}`
}

/** The key is readable and may contain anything; the filename it maps to must not. */
export function recordFileName(key) {
  return `${createHash('sha1').update(key).digest('hex').slice(0, 16)}.json`
}

export function findingsDir(root) {
  return join(root, 'findings')
}

export function findingRecordPath(root, key) {
  return join(findingsDir(root), recordFileName(key))
}

export function findingLeasePath(root, key) {
  return join(findingsDir(root), `${recordFileName(key).replace(/\.json$/, '')}.lease`)
}

/** Attempts already made → the wait before the next one. Attempt 1 is the first send, so 1 → 15 min. */
export function backoffMinutes(attempts, { baseMinutes, factor, ceilingMinutes } = BACKOFF) {
  const wait = baseMinutes * factor ** Math.max(0, attempts - 1)
  return Math.min(wait, ceilingMinutes)
}

export function nextEligibleAt(lastSentAt, attempts, backoff = BACKOFF) {
  return new Date(Date.parse(lastSentAt) + backoffMinutes(attempts, backoff) * 60_000).toISOString()
}

/**
 * Send, or say why not. `attempt` is the number the send about to happen will be, so the record can be
 * written after the mail succeeds without the caller re-deriving the schedule.
 */
export function decideSend(record, now = Date.now(), { backoff = BACKOFF, maxAttempts = 0 } = {}) {
  if (record?.ackedAt) {
    return { action: 'skip', reason: 'acked' }
  }
  const attempts = Number(record?.attempts ?? 0)
  if (attempts === 0) {
    return { action: 'send', attempt: 1, delayMinutes: 0 }
  }
  if (maxAttempts > 0 && attempts >= maxAttempts) {
    return { action: 'skip', reason: 'exhausted' }
  }
  const eligible = Date.parse(record?.nextEligibleAt ?? '')
  if (!Number.isFinite(eligible)) {
    return { action: 'send', attempt: attempts + 1, delayMinutes: 0 }
  }
  if (now < eligible) {
    return {
      action: 'skip',
      reason: 'backoff',
      nextEligibleAt: record.nextEligibleAt,
      waitMinutes: Math.ceil((eligible - now) / 60_000)
    }
  }
  return { action: 'send', attempt: attempts + 1, delayMinutes: backoffMinutes(attempts, backoff) }
}

/** What the bot's turn reads: what was noticed, the evidence, and what the script would do about it. */
export function findingBody(finding, { attempt = 1, key } = {}) {
  const lines = [
    `Finding: ${finding.kind}`,
    `Subject: ${finding.subject}`,
    `Dedupe key: ${key}`,
    `Attempt: ${attempt}`,
    '',
    finding.summary ?? '',
    ''
  ]
  const evidence = finding.evidence ?? {}
  if (Object.keys(evidence).length > 0) {
    lines.push('Evidence:', '```json', JSON.stringify(evidence, null, 2), '```', '')
  }
  if (finding.suggestion) {
    lines.push(
      'The script suggests:',
      typeof finding.suggestion === 'string'
        ? finding.suggestion
        : JSON.stringify(finding.suggestion, null, 2),
      ''
    )
  }
  lines.push(
    'This is a status, not a question: nothing needs to be answered here. Record it as an item and ack',
    `the key (\`node local/finding-ack.mjs ack --key ${key} --item <n>\`) once the item exists — an ack`,
    'before the item exists is how a finding gets lost.'
  )
  return lines.join('\n')
}

/** The exact argv one mail is, so it can be asserted without spawning `orca-np`. */
export function findingMailArgs(finding, { key, attempt = 1, to = DEFAULT_TO }) {
  return [
    'orchestration',
    'send',
    '--to',
    to,
    '--type',
    MAIL_TYPE,
    '--subject',
    `[finding] ${finding.kind}: ${finding.subject}`,
    '--body',
    findingBody(finding, { attempt, key })
  ]
}

// --- the outbox ------------------------------------------------------------------------------------

function baseRecord(finding, key, now) {
  return {
    key,
    kind: finding.kind,
    subject: finding.subject,
    summary: finding.summary ?? '',
    createdAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
    attempts: 0,
    lastSentAt: null,
    nextEligibleAt: null,
    ackedAt: null,
    ackedBy: '',
    item: null,
    lastError: null
  }
}

function applyFinding(record, finding, now) {
  return {
    ...record,
    kind: finding.kind,
    subject: finding.subject,
    summary: finding.summary ?? record.summary,
    evidence: finding.evidence ?? record.evidence ?? null,
    suggestion: finding.suggestion ?? record.suggestion ?? null,
    updatedAt: new Date(now).toISOString()
  }
}

/**
 * Deliver one finding, or answer why not. The only side effect is the mail, which is why every caller
 * (a CLI and `dispatch-guard`) can stub the runner and assert the whole decision.
 */
export function deliverFinding(finding, options = {}) {
  const {
    root = resolveStateRoot(options.stateRoot),
    now = Date.now(),
    backoff = BACKOFF,
    maxAttempts = 0,
    leaseMinutes = SEND_LEASE_MINUTES,
    dryRun = false,
    program = DEFAULT_ORCA_BIN,
    to = DEFAULT_TO,
    runner = spawnSync
  } = options

  const key = findingKey(finding)
  const path = findingRecordPath(root, key)
  const stored = readRecord(path)
  const record = applyFinding(stored ?? baseRecord(finding, key, now), finding, now)
  const decision = decideSend(record, now, { backoff, maxAttempts })
  if (decision.action === 'skip') {
    return {
      key,
      action: 'skip',
      reason: decision.reason,
      delivered: false,
      record: decision.reason === 'acked' ? stored : record,
      ...decision
    }
  }

  const argv = findingMailArgs(finding, { key, attempt: decision.attempt, to })
  if (dryRun) {
    return { key, action: 'send', attempt: decision.attempt, argv, delivered: false, dryRun: true }
  }

  // The lease, not a global lock: two producers noticing the same thing at once must not double-mail,
  // and nothing else about this record needs serialising.
  const leased = takeLease(
    findingLeasePath(root, key),
    { key, pid: process.pid, leaseExpiresAt: leaseExpiresAt(now, leaseMinutes) },
    { now }
  )
  if (!leased) {
    return { key, action: 'skip', reason: 'in-flight', delivered: false }
  }
  try {
    const result = runner(program, argv, { encoding: 'utf8', timeout: MAIL_TIMEOUT_MS })
    if (result?.error || result?.status !== 0) {
      const error =
        result?.error?.message ?? (result?.stderr ?? '').trim() ?? `exit ${result?.status}`
      const failed = {
        ...record,
        // A failed mail consumes no attempt but still waits: a dead channel must not be hammered per tick.
        nextEligibleAt: new Date(now + backoffMinutes(1, backoff) * 60_000).toISOString(),
        lastError: error || `exit ${result?.status}`,
        updatedAt: new Date(now).toISOString()
      }
      writeRecord(path, failed)
      return {
        key,
        action: 'send',
        attempt: decision.attempt,
        argv,
        delivered: false,
        error: failed.lastError
      }
    }
    const sent = {
      ...record,
      attempts: decision.attempt,
      lastSentAt: new Date(now).toISOString(),
      nextEligibleAt: nextEligibleAt(new Date(now).toISOString(), decision.attempt, backoff),
      lastError: null,
      updatedAt: new Date(now).toISOString()
    }
    writeRecord(path, sent)
    return {
      key,
      action: 'send',
      attempt: decision.attempt,
      argv,
      delivered: true,
      nextEligibleAt: sent.nextEligibleAt
    }
  } finally {
    removeRecord(findingLeasePath(root, key))
  }
}

/**
 * The ack a bot's turn makes once the finding is an item. An ack for a key nothing sent is recorded too:
 * "this was noticed and is resolved" must survive a producer that notices it again.
 */
export function ackFinding({
  root = resolveStateRoot(),
  key,
  item = null,
  by = '',
  note = '',
  now = Date.now()
} = {}) {
  const path = findingRecordPath(root, key)
  const stored = readRecord(path)
  if (!stored) {
    const tombstone = {
      ...baseRecord({ kind: key, subject: '' }, key, now),
      ackedAt: new Date(now).toISOString(),
      ackedBy: by,
      item,
      note
    }
    if (createRecord(path, tombstone)) {
      return { action: 'acked', record: tombstone }
    }
    // A producer wrote the record between the read and the create; ack that one instead.
    return ackFinding({ root, key, item, by, note, now })
  }
  const acked = {
    ...stored,
    ackedAt: new Date(now).toISOString(),
    ackedBy: by,
    item: item ?? stored.item ?? null,
    note: note || stored.note || '',
    updatedAt: new Date(now).toISOString()
  }
  writeRecord(path, acked)
  return { action: 'acked', record: acked }
}

export function readOutbox(root) {
  return listRecords(findingsDir(root))
    .map((path) => readRecord(path))
    .filter(Boolean)
    .sort((left, right) => String(left.key).localeCompare(String(right.key)))
}

// --- cli -------------------------------------------------------------------------------------------

function parse(argv) {
  const options = {
    verb: argv[0] ?? 'status',
    kind: '',
    subject: '',
    summary: '',
    evidence: null,
    suggestion: '',
    key: '',
    item: null,
    by: '',
    note: '',
    root: '',
    json: false,
    dryRun: false,
    orcaBin: DEFAULT_ORCA_BIN,
    to: DEFAULT_TO,
    maxAttempts: 0
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const value = () => argv[(index += 1)]
    if (index === 0) {
      continue
    } else if (arg === '--kind') {
      options.kind = value()
    } else if (arg === '--subject') {
      options.subject = value()
    } else if (arg === '--summary') {
      options.summary = value()
    } else if (arg === '--evidence') {
      options.evidence = JSON.parse(value())
    } else if (arg === '--suggestion') {
      options.suggestion = value()
    } else if (arg === '--key') {
      options.key = value()
    } else if (arg === '--item') {
      options.item = Number(value())
    } else if (arg === '--by') {
      options.by = value()
    } else if (arg === '--note') {
      options.note = value()
    } else if (arg === '--state-root') {
      options.root = value()
    } else if (arg === '--orca-bin') {
      options.orcaBin = value()
    } else if (arg === '--to') {
      options.to = value()
    } else if (arg === '--max-attempts') {
      options.maxAttempts = Number(value())
    } else if (arg === '--dry-run') {
      options.dryRun = true
    } else if (arg === '--json') {
      options.json = true
    } else {
      throw new Error(`unknown argument: ${arg}`)
    }
  }
  return options
}

function runSend(options) {
  const root = resolveStateRoot(options.root)
  const result = deliverFinding(
    {
      kind: options.kind,
      subject: options.subject,
      summary: options.summary,
      evidence: options.evidence,
      suggestion: options.suggestion || undefined
    },
    {
      root,
      dryRun: options.dryRun,
      program: options.orcaBin,
      to: options.to,
      maxAttempts: options.maxAttempts
    }
  )
  if (options.json) {
    console.log(
      JSON.stringify(
        {
          key: result.key,
          action: result.action,
          reason: result.reason,
          delivered: result.delivered,
          attempt: result.attempt,
          nextEligibleAt: result.nextEligibleAt
        },
        null,
        2
      )
    )
  } else if (result.action === 'skip') {
    console.log(
      `nothing to send: ${result.key} (${result.reason}${result.waitMinutes ? `, ~${result.waitMinutes} min` : ''})`
    )
  } else if (result.delivered) {
    console.log(
      `sent ${result.key} (attempt ${result.attempt}); next eligible ${result.nextEligibleAt}`
    )
  } else if (result.dryRun) {
    console.log(`would send ${result.key} (attempt ${result.attempt})`)
    console.log(result.argv.join(' '))
  } else {
    console.error(`could not send ${result.key}: ${result.error}`)
    return 1
  }
  return result.action === 'skip' ? 3 : 0
}

function runAck(options) {
  const root = resolveStateRoot(options.root)
  if (!options.key) {
    throw new Error('ack needs --key <kind:subject>')
  }
  const result = ackFinding({
    root,
    key: options.key,
    item: options.item,
    by: options.by,
    note: options.note
  })
  if (options.json) {
    console.log(JSON.stringify(result, null, 2))
  } else {
    console.log(`acked ${options.key}${options.item ? ` as item ${options.item}` : ''}`)
  }
  return 0
}

function runStatus(options) {
  const root = resolveStateRoot(options.root)
  const now = Date.now()
  const outbox = readOutbox(root)
  if (options.json) {
    console.log(JSON.stringify({ root, findings: outbox }, null, 2))
    return 0
  }
  console.log(`state: ${root}`)
  if (outbox.length === 0) {
    console.log('no findings recorded')
    return 0
  }
  for (const entry of outbox) {
    const state = entry.ackedAt
      ? `acked${entry.item ? ` as item ${entry.item}` : ''}`
      : entry.attempts > 0
        ? `sent x${entry.attempts}, next ${entry.nextEligibleAt}${Date.parse(entry.nextEligibleAt) <= now ? ' (due)' : ''}`
        : 'never sent'
    console.log(`  ${entry.key}: ${state}`)
  }
  return 0
}

export function main(argv) {
  const options = parse(argv)
  switch (options.verb) {
    case 'send':
      return runSend(options)
    case 'ack':
      return runAck(options)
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
    console.error(`finding-ack: ${error.message ?? error}`)
    process.exitCode = 2
  }
}

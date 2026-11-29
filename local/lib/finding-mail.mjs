// The parts of a finding that are pure: its dedupe key, its schedule, the mail it produces. Kept apart from
// the outbox (which writes state) so the schedule can be read — and tested — as arithmetic.
import { createHash } from 'node:crypto'
import { join } from 'node:path'

/**
 * Exponential backoff, doubling from 15 minutes to a daily ceiling: 15, 30, 60, 120, 240, 480, 960 then
 * 1440 for every later attempt. The ceiling is what keeps a genuinely persistent finding to one wake a day
 * instead of one a tick.
 */
export const BACKOFF = { baseMinutes: 15, factor: 2, ceilingMinutes: 24 * 60 }

/** Short: a mail is one spawn. Long enough to cover a slow `orca-np` start, short enough to retry. */
export const SEND_LEASE_MINUTES = 5

/** §3 fact 3: an automation's PATH has `orca-np`, not `orca`. §3 fact 4: a script's mail is a status. */
export const DEFAULT_ORCA_BIN = 'orca-np'
export const MAIL_TYPE = 'status'
/** One dispatcher (§2): every script's finding goes to the workflow monitor, who files it. */
export const DEFAULT_TO = 'bot:workflow-monitor'

export const MAIL_TIMEOUT_MS = 60_000

function slug(text) {
  return String(text ?? '')
    .trim()
    .toLowerCase()
    .replaceAll(/\s+/g, '-')
}

/**
 * One key per finding type: `kind:subject`, so re-noticing the same thing is the same key. A kind may
 * itself contain a colon (`refusal:held`), which is why the pair is only ever split at the caller, never
 * re-parsed here.
 */
export function findingKey({ kind, subject } = {}) {
  if (!slug(kind) || !slug(subject)) {
    throw new Error('a finding needs a kind and a subject to have a dedupe key')
  }
  return `${slug(kind)}:${slug(subject)}`
}

/** The key is readable and may contain anything; the filename it maps to must not. */
export function recordFileName(key) {
  return `${createHash('sha1').update(String(key)).digest('hex').slice(0, 16)}.json`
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
  return Math.min(baseMinutes * factor ** Math.max(0, attempts - 1), ceilingMinutes)
}

export function nextEligibleAt(lastSentAt, attempts, backoff = BACKOFF) {
  return new Date(Date.parse(lastSentAt) + backoffMinutes(attempts, backoff) * 60_000).toISOString()
}

/**
 * Send, or say why not. `attempt` is the number the send about to happen will be, so the record can be
 * written after the mail succeeds without the caller re-deriving the schedule.
 *
 * A record with `attempts: 0` is *not* automatically eligible: a first mail that failed leaves zero attempts
 * plus a `nextEligibleAt`, and sending on sight would spawn a dead channel on every tick.
 */
export function decideSend(record, now = Date.now(), { backoff = BACKOFF, maxAttempts = 0 } = {}) {
  if (record?.ackedAt) {
    return { action: 'skip', reason: 'acked' }
  }
  const attempts = Number(record?.attempts ?? 0)
  if (maxAttempts > 0 && attempts >= maxAttempts) {
    return { action: 'skip', reason: 'exhausted' }
  }
  const eligible = Date.parse(record?.nextEligibleAt ?? '')
  if (Number.isFinite(eligible) && now < eligible) {
    return {
      action: 'skip',
      reason: 'backoff',
      nextEligibleAt: record.nextEligibleAt,
      waitMinutes: Math.ceil((eligible - now) / 60_000)
    }
  }
  return {
    action: 'send',
    attempt: attempts + 1,
    delayMinutes: attempts === 0 ? 0 : backoffMinutes(attempts, backoff)
  }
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

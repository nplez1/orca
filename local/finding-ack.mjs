#!/usr/bin/env node
/**
 * `finding-ack` — one dedupe key per finding type, a lease on the send, an ack on the recorded item.
 *
 * Two obvious designs are both wrong, and this is the middle one:
 *
 *   - **ack on send** loses a finding whose turn died between the mail and the work. The mail was the only
 *     copy, and the script has already decided never to send it again.
 *   - **ack on action** — the bot acks once it has *acted* — re-mails every tick. A persistent finding then
 *     costs 288 wakes a day, which is the review's finding 10.
 *
 * So the record has three pieces of state instead of one: a short **send lease** (two producers cannot
 * double-mail, and a dead sender holds a key for one lease, no longer), a **`sent`-but-unacked** record that
 * stays eligible (nothing is lost), and **exponential backoff** between sends to a daily ceiling (nothing
 * spams). `ack --item <n>` is the only closer, made by the bot *after* the item exists.
 *
 * Why the key is `kind:subject`: one key per *finding type*, so the third red gate on one PR is the same
 * finding and not three wakes, while a different kind of problem about the same subject stays its own.
 * Because the key is per type, a condition that is fixed and breaks again needs `reopen` — an ack is
 * terminal on purpose, and the producer that knows it recurred is the one that should say so.
 *
 * Why this cannot write the item itself: `Only a bot writes items` (§3 fact 1) — every recorded state change
 * is a bot turn. The script decides whether to mail; the bot decides what the finding means, files the item
 * and acks the key. Mail is `--type status` (§3 fact 4): a script's reply is refused with
 * `terminal_not_found`, so it may never ask a question.
 *
 *   node local/finding-ack.mjs send --kind gate-red --subject pr-1234 --summary "gates red: lint" \
 *        [--evidence '{"step":"lint"}'] [--suggestion "…"] [--dry-run]
 *   node local/finding-ack.mjs ack --key gate-red:pr-1234 --item 57 [--by workflow-monitor]
 *   node local/finding-ack.mjs reopen --key gate-red:pr-1234 --reason "red again after the fix"
 *   node local/finding-ack.mjs status [--json]
 *
 * Exit: 0 sent, acked or reopened; 3 nothing to send yet (backoff, in flight, or acked — silence is the
 * healthy output); 1 the mail failed, which stays loud so a broken channel cannot look like quiet health.
 */
import { realpathSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { resolveStateRoot, stampHeartbeat } from './lib/bot-state.mjs'
import {
  BACKOFF,
  DEFAULT_ORCA_BIN,
  DEFAULT_TO,
  MAIL_TYPE,
  SEND_LEASE_MINUTES,
  backoffMinutes,
  decideSend,
  findingBody,
  findingKey,
  findingLeasePath,
  findingMailArgs,
  findingRecordPath,
  findingsDir,
  nextEligibleAt,
  recordFileName
} from './lib/finding-mail.mjs'
import {
  ackFinding,
  deliverFinding,
  findingsMutex,
  readOutbox,
  reopenFinding
} from './lib/finding-outbox.mjs'

// One import path per script: callers (`dispatch-guard`, tests) re-export through this module.
export {
  BACKOFF,
  DEFAULT_ORCA_BIN,
  DEFAULT_TO,
  MAIL_TYPE,
  SEND_LEASE_MINUTES,
  ackFinding,
  backoffMinutes,
  decideSend,
  deliverFinding,
  findingBody,
  findingKey,
  findingLeasePath,
  findingMailArgs,
  findingRecordPath,
  findingsDir,
  findingsMutex,
  nextEligibleAt,
  readOutbox,
  recordFileName,
  reopenFinding
}

const HEARTBEAT_SCRIPT = 'finding-ack'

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
    reason: '',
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
    if (arg === '--kind') {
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
    } else if (arg === '--reason') {
      options.reason = value()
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
    } else if (index === 0) {
      continue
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
          nextEligibleAt: result.nextEligibleAt,
          error: result.error ?? null
        },
        null,
        2
      )
    )
    // A failed mail is a failure in every output mode: the JSON must not read as success.
    return result.action !== 'skip' && result.delivered === false && !result.dryRun
      ? 1
      : result.action === 'skip'
        ? 3
        : 0
  }
  if (result.action === 'skip') {
    const wait = result.waitMinutes ? `, ~${result.waitMinutes} min` : ''
    console.log(`nothing to send: ${result.key} (${result.reason}${wait})`)
    return 3
  }
  if (result.delivered) {
    console.log(
      `sent ${result.key} (attempt ${result.attempt}); next eligible ${result.nextEligibleAt}`
    )
    return 0
  }
  if (result.dryRun) {
    console.log(`would send ${result.key} (attempt ${result.attempt})`)
    console.log(result.argv.join(' '))
    return 0
  }
  console.error(`could not send ${result.key}: ${result.error}`)
  return 1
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

function runReopen(options) {
  const root = resolveStateRoot(options.root)
  if (!options.key) {
    throw new Error('reopen needs --key <kind:subject>')
  }
  const result = reopenFinding({ root, key: options.key, reason: options.reason })
  if (result.action !== 'reopened') {
    console.log(`nothing to reopen: ${options.key} (${result.reason})`)
    return 3
  }
  console.log(`reopened ${options.key}; it will be mailed on its next send`)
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
    const due = entry.nextEligibleAt ? Date.parse(entry.nextEligibleAt) <= now : true
    const state = entry.ackedAt
      ? `acked${entry.item ? ` as item ${entry.item}` : ''}`
      : entry.attempts > 0
        ? `sent x${entry.attempts}, next ${entry.nextEligibleAt}${due ? ' (due)' : ''}`
        : entry.nextEligibleAt
          ? `never sent, retry after ${entry.nextEligibleAt}`
          : 'never sent'
    console.log(
      `  ${entry.key}: ${state}${entry.lastError ? ` — last error: ${entry.lastError}` : ''}`
    )
  }
  return 0
}

export function main(argv) {
  const options = parse(argv)
  const verbs = { send: runSend, ack: runAck, reopen: runReopen, status: runStatus }
  const run = verbs[options.verb]
  if (!run) {
    throw new Error(`unknown verb: ${options.verb}`)
  }
  const root = resolveStateRoot(options.root)
  try {
    const code = run(options)
    stampHeartbeat(root, { script: HEARTBEAT_SCRIPT, ok: true, detail: `${options.verb}:${code}` })
    return code
  } catch (error) {
    stampHeartbeat(root, {
      script: HEARTBEAT_SCRIPT,
      ok: false,
      detail: error.message ?? String(error)
    })
    throw error
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    process.exitCode = main(process.argv.slice(2))
  } catch (error) {
    console.error(`finding-ack: ${error.message ?? error}`)
    process.exitCode = 2
  }
}

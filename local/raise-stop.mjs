#!/usr/bin/env node
// A stop, raised (bot-system-spec.md §7, §9 `raise-stop`).
//
// Why this is a script and not a bot's judgement: §7's last line — only causes 2 and 9 need a model *to
// raise*. Every other cause is a predicate over state the board and the markers already hold, its options
// are a fixed set, and each option's action is code. A bot asked to decide "is this a stop?" on every red
// gate is a bot that will sometimes say yes, and the loop's whole point is that the same state produces
// the same next action.
//
// The table is `local/lib/stop-causes.mjs`; this file is the two ways to reach it:
//
//   node local/raise-stop.mjs --detect --state-file state.json   # which cause fires, if any
//   node local/raise-stop.mjs --cause 3 --item 12 --evidence base-repro.json --dry-run
//   node local/raise-stop.mjs --options --cause 3                # the fixed option set, as data
//
// A stop is a `needs-you` item on Hermes's shelf carrying the work item's id (§7), and a botless script
// cannot write an item (§3 fact 1) — so this prints or mails the `--type status` finding that carries the
// write, and the owning bot records it verbatim. Unanswered, nothing merges, the branch is never reset or
// deleted, and spend stops; nothing here can change that default.
//
// Exit: 0 for a raised stop or a "no cause fires", 1 when a predicate says the merged tree is fine but a
// caller asked anyway, 2 for a usage problem or a model-only cause raised without its evidence.

import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { DEFAULT_ORCA, statusMail } from './lib/bot-status-mail.mjs'
import {
  MODELLED_CAUSES,
  STOP_CAUSES,
  stopCause,
  stopCauseFor,
  stopMail,
  stopOptions
} from './lib/stop-causes.mjs'

export function usage() {
  return `usage: node local/raise-stop.mjs (--detect --state-file <path|-> | --cause <1-9> --item <n>)

  --detect --state-file <path|->   evaluate §7's predicates over one item's state
  --cause <1-9>                    raise this cause, with its fixed option set
  --item <n>                       the work item the stop is about (§7: the answer is routed by it)
  --context <text>                 one line of context, recorded as the item's comment
  --evidence <path|->              evidence the cause requires; repeatable
  --recommended <n>                mark option n as the recommendation
  --version <n>                    the item's own Version, for --expected-version
  --options                        print the cause's fixed option set as JSON, then exit
  --bot <name>                     who the status mail goes to (default ${'workflow-monitor'})
  --orca <path>                    the CLI to call (default ${DEFAULT_ORCA})
  --json                           machine-readable output
  --help

Why there is no --dry-run and no default send: a status mail wakes a bot (§9), so nothing leaves this
process unless --send is passed. Without it, it prints exactly what it would mail.`
}

export function parseArgs(argv) {
  const options = {
    detect: false,
    cause: null,
    item: null,
    context: null,
    evidence: [],
    recommended: null,
    version: null,
    options: false,
    bot: 'workflow-monitor',
    orca: DEFAULT_ORCA,
    json: false,
    send: false,
    stateFile: null,
    help: false
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const value = () => {
      index += 1
      if (index >= argv.length) {
        throw new Error(`${arg} needs a value\n${usage()}`)
      }
      return argv[index]
    }
    if (arg === '--detect') {
      options.detect = true
    } else if (arg === '--cause') {
      options.cause = Number(value())
    } else if (arg === '--item') {
      options.item = Number(value())
    } else if (arg === '--context') {
      options.context = value()
    } else if (arg === '--evidence') {
      options.evidence.push(value())
    } else if (arg === '--recommended') {
      options.recommended = Number(value())
    } else if (arg === '--version') {
      options.version = Number(value())
    } else if (arg === '--options') {
      options.options = true
    } else if (arg === '--bot') {
      options.bot = value()
    } else if (arg === '--orca') {
      options.orca = value()
    } else if (arg === '--json') {
      options.json = true
    } else if (arg === '--send') {
      options.send = true
    } else if (arg === '--state-file') {
      options.stateFile = value()
    } else if (arg === '--help' || arg === '-h') {
      options.help = true
    } else {
      throw new Error(`unknown argument: ${arg}\n${usage()}`)
    }
  }
  if (options.detect && !options.stateFile) {
    throw new Error(`--detect needs --state-file\n${usage()}`)
  }
  if (!options.detect && options.cause === null) {
    throw new Error(`either --detect or --cause <n> is required\n${usage()}`)
  }
  if (options.cause !== null && !Number.isInteger(options.cause)) {
    throw new Error(`--cause takes 1..9, got ${String(options.cause)}`)
  }
  if (!options.detect && options.item === null && !options.options) {
    throw new Error(`--cause needs --item <n>: the stop carries the item's id (§7)`)
  }
  return options
}

function readArgument(path) {
  return path === '-' ? readFileSync(0, 'utf8') : readFileSync(path, 'utf8')
}

/**
 * §7 gives every cause an evidence column, so a raised stop cites it. For causes 2 and 9 the report *is* the
 * only evidence there can be — nothing in recorded state implies them — so without it there is no stop at
 * all, only a script guessing that a red gate meant "cannot be implemented".
 */
export function evidenceProblem({ cause, evidence }) {
  const row = stopCause(cause)
  if (evidence.length > 0) {
    return null
  }
  return row.needsModel
    ? `stop ${String(cause)} is raised by a model, so it needs the report as --evidence (§7)`
    : `stop ${String(cause)} requires its evidence: ${row.evidence}`
}

/** One line of context when the caller gave none: enough for an owner to know what they are answering. */
export function contextFor({ cause, context }) {
  const row = stopCause(cause)
  return context ?? fit(`${row.cause}; ${row.evidence}`, 200)
}

/** The line the mail cites: a report's first non-empty line, not its heading's blank siblings. */
export function firstLine(text) {
  const line = String(text ?? '')
    .split('\n')
    .map((entry) => entry.trim())
    .find(Boolean)
  return line ?? ''
}

function fit(text, max) {
  const value = String(text ?? '')
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`
}

export function raiseStop({
  cause,
  item,
  context = null,
  evidence = [],
  recommended = null,
  version = null,
  orca = DEFAULT_ORCA,
  bot = 'workflow-monitor'
}) {
  return {
    cause,
    mail: stopMail({
      id: cause,
      number: item,
      expectedVersion: version,
      context: contextFor({ cause, context }),
      evidence,
      recommended,
      orca
    }),
    to: bot,
    orca
  }
}

function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    process.stdout.write(usage())
    return 0
  }
  if (options.options) {
    process.stdout.write(
      `${JSON.stringify(
        STOP_CAUSES.filter((row) => options.cause === null || row.id === options.cause).map(
          (row) => ({
            id: row.id,
            cause: row.cause,
            evidence: row.evidence,
            needsModel: row.needsModel,
            ask: row.ask,
            options: row.options.map((option) => ({
              key: option.key,
              label: option.label,
              detail: option.detail,
              action: option.action
            }))
          })
        ),
        null,
        2
      )}\n`
    )
    return 0
  }
  if (options.detect) {
    const state = JSON.parse(readArgument(options.stateFile))
    const cause = stopCauseFor(state)
    if (options.json) {
      process.stdout.write(`${JSON.stringify({ cause, modelled: MODELLED_CAUSES.has(cause) })}\n`)
      return 0
    }
    if (cause === null) {
      process.stdout.write('no §7 predicate holds: nothing to raise\n')
      return 0
    }
    const row = stopCause(cause)
    process.stdout.write(
      [
        `stop ${String(cause)}: ${row.cause}`,
        `evidence required: ${row.evidence}`,
        `options: ${stopOptions(cause)
          .map((option) => option.label)
          .join(' / ')}`,
        ''
      ].join('\n')
    )
    return 0
  }

  const evidence = options.evidence.map(readArgument)
  const problem = evidenceProblem({ cause: options.cause, evidence })
  if (problem) {
    console.error(`raise-stop: refusing: ${problem}`)
    return 2
  }
  const raised = raiseStop({
    cause: options.cause,
    item: options.item,
    context: options.context,
    evidence: evidence.map(firstLine),
    recommended: options.recommended,
    version: options.version,
    orca: options.orca,
    bot: options.bot
  })
  const mail = statusMail({
    to: raised.to,
    item: options.item,
    subject: raised.mail.subject,
    body: raised.mail.body,
    orca: raised.orca
  })
  if (!options.send) {
    if (options.json) {
      process.stdout.write(
        `${JSON.stringify(
          {
            cause: raised.cause,
            to: raised.to,
            subject: raised.mail.subject,
            record: raised.mail.record,
            command: mail.command
          },
          null,
          2
        )}\n`
      )
    } else {
      process.stdout.write(`${mail.body}\n${mail.command}\n`)
    }
    return 0
  }
  const sent = spawnSync(mail.argv[0], mail.argv.slice(1), { input: mail.body, encoding: 'utf8' })
  if (sent.status !== 0) {
    // A send that fails is a failure here, not a silent one: the caller asked for the wake.
    console.error(`raise-stop: the status mail was not sent: ${sent.stderr ?? sent.status}`)
    return 1
  }
  process.stdout.write(`sent ${mail.command}\n`)
  return 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    process.exitCode = main()
  } catch (error) {
    console.error(`raise-stop: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 2
  }
}

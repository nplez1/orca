// What a botless script may say, and how it says it.
//
// Platform fact 1 (bot-system-spec.md §3): only a bot's own chat writes items, so `item add`, `item set`
// and `item comment` from anything else fail. Platform fact 4: a botless command reaches a bot only as
// `--type status` — information, nothing back — never as a question. So every transition a script wants
// is one mail to the owning bot, and its body carries the write as a single line the bot can paste
// verbatim: a line this module built and validated, not one a bot has to compose from prose.
//
// Why the words are translated here rather than at each call site: a bot item is *stored* as `working`
// and `needs_you`, and the CLI only ever shows an agent `in-progress` (flags) and `in_progress` (`--json`)
// — `src/cli/bots/bot-item-cli-status.ts`. So the stored name must never reach a flag, and the CLI's name
// must never reach a comparison. Both directions go through this module and `parseItemList`.

/** Platform fact 3: a botless command calls `orca-np`; a bare `orca` is not on PATH there. */
export const DEFAULT_ORCA = 'orca-np'

/** The only type a script sends. A question would be refused with `terminal_not_found` (fact 4). */
export const STATUS_TYPE = 'status'

/** Fences a verbatim write in the mail body, so a bot (or a reader) sees where the command starts. */
export const RECORD_FENCE = 'orca-bot-record'

/** The statuses an item is stored with (`src/shared/bots/bot-items.ts`). */
export const STORED_STATUSES = ['planned', 'working', 'waiting', 'needs_you', 'done', 'canceled']

/** The CLI's own flag word for each stored status (`bot-item-cli-status.ts`), which is what a write takes. */
export const STATUS_FLAGS = {
  planned: 'planned',
  working: 'in-progress',
  waiting: 'waiting',
  needs_you: 'needs-you',
  done: 'done',
  canceled: 'canceled'
}

/** The CLI's `--json` spelling, mapped back to the stored status a guard compares against. */
export function storedStatus(value) {
  if (value === 'in_progress' || value === 'in-progress') {
    return 'working'
  }
  if (value === 'needs-you') {
    return 'needs_you'
  }
  return STORED_STATUSES.includes(value) ? value : String(value ?? '')
}

/** One line, from `BOT_ITEM_LIMITS.wait` in `src/shared/bots/bot-items.ts`. */
export const WAIT_NOTE_MAX = 200

/** `bot item set` asks for one line under 140 characters, ending in `?`. */
export const ASK_MAX = 140

const SAFE_ARGUMENT = /^[A-Za-z0-9@%_+=:,./#-]+$/

/** A leading dash is a flag to the CLI, and a leading `#`/`=` is a comment or an assignment to a shell. */
const FLAG_LOOKING = /^[-#=]/

/** One shell word, quoted only when it needs it; the printed form of an argv a human may paste. */
export function shellQuote(value) {
  const text = String(value)
  if (text === '') {
    return "''"
  }
  return SAFE_ARGUMENT.test(text) ? text : `'${text.replaceAll("'", `'\\''`)}'`
}

/** An argv as the line a shell would run — what the scripts print and the mail quotes. */
export function argvLine(argv) {
  return argv.map(shellQuote).join(' ')
}

function oneLine(value) {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Why every problem and not the first: a mail is one round trip to a bot that then runs the line, so a
 * line refused there costs a whole turn. The caller reports them together.
 */
export function setLineProblems({
  status,
  note = null,
  comment = null,
  ask = null,
  options = [],
  recommended = null,
  reason = null
}) {
  const problems = []
  if (!STORED_STATUSES.includes(status)) {
    problems.push(`status ${JSON.stringify(status)} is not one of ${STORED_STATUSES.join(', ')}`)
  }
  if (status === 'waiting' && !oneLine(note)) {
    problems.push('a waiting item needs --note naming what will wake it')
  }
  if (oneLine(note).length > WAIT_NOTE_MAX) {
    problems.push(`the wait note is over ${WAIT_NOTE_MAX} characters`)
  }
  if (status === 'canceled' && !oneLine(reason)) {
    problems.push('a canceled item needs --reason')
  }
  for (const [label, value] of [
    ['the comment', comment],
    ['the note', note],
    ['the ask', ask],
    ['the reason', reason],
    ...options.map((option) => ['an option', oneLine(option.label)])
  ]) {
    if (value !== null && value !== undefined && FLAG_LOOKING.test(oneLine(value))) {
      problems.push(
        `${label} starts with a dash, # or =, which a CLI or a shell reads as syntax; reword it`
      )
    }
  }
  if (comment !== null && !oneLine(comment)) {
    problems.push('the comment is empty')
  }
  if (ask !== null) {
    const question = oneLine(ask)
    if (!question.endsWith('?')) {
      problems.push('the ask does not end in ?')
    }
    if (question.length > ASK_MAX) {
      problems.push(`the ask is ${question.length} characters, over ${ASK_MAX}`)
    }
    if (options.length === 0) {
      problems.push('an ask with no option gives the owner nothing to pick')
    }
  }
  if (options.length > 0 && ask === null) {
    problems.push('options belong to an ask')
  }
  const labels = options.map((option) => oneLine(option.label).toLowerCase())
  if (new Set(labels).size !== labels.length) {
    problems.push('two options carry the same label')
  }
  for (const option of options) {
    if (!oneLine(option.label)) {
      problems.push('an option has an empty label')
    }
  }
  if (recommended !== null) {
    if (!Number.isInteger(recommended) || recommended < 1 || recommended > options.length) {
      problems.push(`--recommended ${String(recommended)} names no option (1..${options.length})`)
    }
  }
  return problems
}

/**
 * The `bot item set` line, as a bot would run it. `expectedVersion` comes from the item's own Version,
 * so a stale mail cannot overwrite a transition another turn already recorded.
 */
export function botItemSetLine({
  orca = DEFAULT_ORCA,
  number,
  status,
  expectedVersion = null,
  note = null,
  comment = null,
  ask = null,
  options = [],
  recommended = null,
  reason = null
}) {
  if (!Number.isInteger(number) || number < 1) {
    throw new Error(`bot item set needs an item number, got ${JSON.stringify(number)}`)
  }
  const problems = setLineProblems({ status, note, comment, ask, options, recommended, reason })
  if (problems.length > 0) {
    throw new Error(`refusing an invalid write: ${problems.join('; ')}`)
  }
  const argv = [orca, 'bot', 'item', 'set', String(number)]
  if (expectedVersion !== null) {
    argv.push('--expected-version', String(expectedVersion))
  }
  argv.push('--status', STATUS_FLAGS[status])
  if (note !== null) {
    argv.push('--note', oneLine(note))
  }
  if (reason !== null) {
    argv.push('--reason', oneLine(reason))
  }
  if (comment !== null) {
    argv.push('--comment', oneLine(comment))
  }
  if (ask !== null) {
    argv.push('--ask', oneLine(ask))
    for (const option of options) {
      const label = oneLine(option.label)
      const detail = oneLine(option.detail)
      argv.push('--option', detail ? `${label} | ${detail}` : label)
    }
    if (recommended !== null) {
      argv.push('--recommended', String(recommended))
    }
  }
  return argvLine(argv)
}

/** The same for a transition that records no status change: a comment on the item. */
export function botItemCommentLine({ orca = DEFAULT_ORCA, number, text }) {
  if (!Number.isInteger(number) || number < 1) {
    throw new Error(`bot item comment needs an item number, got ${JSON.stringify(number)}`)
  }
  const body = oneLine(text)
  if (!body) {
    throw new Error('refusing an empty comment')
  }
  return argvLine([orca, 'bot', 'item', 'comment', String(number), '--text', body])
}

/**
 * §7 puts a stop on Hermes's shelf as its own decision item carrying the work item's id. A botless script
 * cannot create one (§3 fact 1), so this is the line the bot that owns the work item runs with `--for`.
 * Why the question and options go in the description rather than `--ask`: `bot item add` takes no `--ask`
 * and no `--comment` (`src/cli/specs/bot-items.ts`), and the shelf's owner is the one that asks the owner —
 * restating an ask the CLI cannot set would produce a line that is refused, or an item nobody can answer.
 */
export function decisionItemLine({
  orca = DEFAULT_ORCA,
  workNumber,
  ask,
  options = [],
  host = 'Hermes'
}) {
  const choices = options
    .map((option, index) => `${String(index + 1)}. ${oneLine(option.label)}`)
    .join(' ')
  const description = [
    `Work item #${String(workNumber)} is needs-you and waits on this answer.`,
    `Question: ${oneLine(ask)}`,
    choices ? `Options: ${choices}` : null,
    `The answer routes by work item #${String(workNumber)}; nothing merges and spend stops until then.`
  ]
    .filter(Boolean)
    .join(' ')
  return argvLine([
    orca,
    'bot',
    'item',
    'add',
    '--for',
    `bot:${host}`,
    '--title',
    `Stop: ${oneLine(ask)} (#${String(workNumber)})`,
    '--description',
    description
  ])
}

/** A body with verbatim writes under it, fenced so nothing reads them as prose to paraphrase. */
export function withRecord(body, records) {
  const lines = Array.isArray(records) ? records : [records]
  return `${String(body).trimEnd()}\n\nRecord verbatim:\n\n\`\`\`${RECORD_FENCE}\n${lines.join('\n')}\n\`\`\`\n`
}

/**
 * The status mail: one message about one item, carrying the writes. The body goes on stdin
 * (`--body-file -`), so no shell quoting reaches the prose.
 */
export function statusMail({ to, item, subject, body, orca = DEFAULT_ORCA }) {
  if (!to) {
    throw new Error('status mail needs a bot to send to')
  }
  if (!subject) {
    throw new Error('status mail needs a subject')
  }
  const argv = [
    orca,
    'orchestration',
    'send',
    '--to',
    `bot:${to}`,
    ...(Number.isInteger(item) ? ['--item', String(item)] : []),
    '--type',
    STATUS_TYPE,
    '--subject',
    oneLine(subject),
    '--body-file',
    '-'
  ]
  return { argv, body: `${String(body).trimEnd()}\n`, command: argvLine(argv) }
}

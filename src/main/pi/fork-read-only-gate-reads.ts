// The reads the Pi gate allows beyond the policy it mirrors, as generated source like the Windows half.
// Why they exist: 1,128 of the 4,743 shell commands Pi look runs made in 2026-11 and 2026-12 were
// refused, and nearly all were reads: `git -C <repo> log`, a double-quoted path, `| head -40`, `date`.
// Each rule lists what is allowed and refuses the rest, and everything still passes the mirrored policy
// unless a rule here answers for it. POSIX only: on Windows the gate applies the mirrored policy alone.
export const PI_LOOK_AROUND_EXTRA_READS_SOURCE = String.raw`
// Set over any repository's own config, for every git this run starts. A branch can carry a bare
// repository as ordinary files, whose config can name a program git runs on "status", and "status" also
// runs a hook when it refreshes the index: with a relative core.hooksPath, that is a checked-out file.
const GIT_HARDENING = [
  ['safe.bareRepository', 'explicit'],
  ['core.fsmonitor', 'false'],
  ['core.hooksPath', '/dev/null']
]

function hardenGit(env) {
  let count = Number.parseInt(env.GIT_CONFIG_COUNT ?? '', 10) || 0
  for (const [key, value] of GIT_HARDENING) {
    env['GIT_CONFIG_KEY_' + count] = key
    env['GIT_CONFIG_VALUE_' + count] = value
    count++
  }
  env.GIT_CONFIG_COUNT = String(count)
  env.GIT_OPTIONAL_LOCKS = '0'
}

// A read of a device or a pipe may never end, and no check of its name can tell.
const READ_LIMIT_SECONDS = 120

function limitTime(input) {
  if (!(input.timeout > 0 && input.timeout <= READ_LIMIT_SECONDS)) {
    input.timeout = READ_LIMIT_SECONDS
  }
}

// Double quotes around text no shell expands mean what single quotes do, so they are read as those.
// Any other quote leaves the command as written, for the mirrored check to refuse.
const QUOTES = /'[^'\n\r]*'|"\$\{ORCA_CLI_COMMAND:-orca\}"(?=[ \t])|"([^"'\\$\x60!\n\r]*)"|['"]/g

function plainQuotes(command) {
  let readable = true
  const plain = command.replace(QUOTES, (whole, inner) => {
    if (inner !== undefined) {
      return "'" + inner + "'"
    }
    if (whole.length === 1) {
      readable = false
    }
    return whole
  })
  return readable ? plain : command
}

// One pipe, ending a part, into a program that can only shorten or count what it is given.
const SHORTENED =
  /[ \t]*\|[ \t]*(?:(?:head|tail)(?:[ \t]+(?:-\d+|-[nc][ \t]*\d+))?|wc[ \t]+-[lwc])(?:[ \t]+2>(?:&1|\/dev\/null))?$/

// "git -C <absolute path>": the same read, of a repository the run is not standing in.
const GIT_DIRECTORY = /^git[ \t]+-C[ \t]+(?:'\/[^'\n\r]*'|\/[A-Za-z0-9._/:=@,+-]*)(?=[ \t])/

const everyFlag = (args, allowed) =>
  args.every((word) => !/^[-+]/.test(word) || allowed.test(word))

// Files these read are ones Pi's own read, grep and ls tools already reach. Flags are listed, not
// refused by name: "tail -f" (or "+5f") never ends, and some greps have flags that run a program.
const FILE_READS = {
  ls: /^-[A-Za-z0-9]+$/,
  wc: /^-[lwcm]+$/,
  head: /^(?:-(?:\d+|[nc]\d*|[qv])|\+\d+)$/,
  tail: /^(?:-(?:\d+|[nc]\d*|[qv])|\+\d+)$/,
  grep: /^(?:-[nrRiIlLcowvEFshHqx]*(?:[ABCm]\d*|e)?|--(?:include|exclude|exclude-dir)=.+|--)$/
}

const GH_READS = [
  ['release', 'list'],
  ['release', 'view'],
  ['search', 'prs'],
  ['search', 'issues']
]

// "gh api" sends a GET unless a flag says otherwise, so only flags that shape the answer are allowed.
function ghApiRefusal(args) {
  const [endpoint = '', ...flags] = args
  if (!/^\/?repos\/[^:]+$/.test(endpoint) || /\.\.|%2e/i.test(endpoint)) {
    return notARead('"gh api" may only read a path under repos/, given first')
  }
  for (let index = 0; index < flags.length; index++) {
    if (flags[index] === '--jq' || flags[index] === '-q') {
      index++
    } else if (flags[index] !== '--paginate' && !flags[index].startsWith('--jq=')) {
      return notARead('"gh api" may only take --jq and --paginate')
    }
  }
  return null
}

// Null when the part is one of these reads, a reason when it is one misused, undefined when it is
// neither and the mirrored policy decides.
function extraReadRefusal(part) {
  const read = part.replace(TRAILING_REDIRECT.bash, '')
  if (/^echo[ \t]+=+$/.test(read)) {
    return null
  }
  const parsed = words(read)
  if (!parsed || parsed.length === 0) {
    return undefined
  }
  const [program, ...args] = parsed.map((word) => word.text)
  if (Object.hasOwn(FILE_READS, program)) {
    return everyFlag(args, FILE_READS[program])
      ? null
      : notARead('"' + program + '" was given a flag this run may not use')
  }
  switch (program) {
    case 'echo':
      return null
    case 'pwd':
      return args.length === 0 ? null : notARead('"pwd" takes no arguments here')
    case 'date':
      return args.every((word) => word === '-u' || word.startsWith('+'))
        ? null
        : notARead('"date" may only print the time, with -u or a +format')
    case 'cd':
      return args.length === 1 && args[0].startsWith('/')
        ? null
        : notARead('"cd" takes one absolute path here')
    case 'gh': {
      if (args[0] === 'api') {
        return ghApiRefusal(args.slice(1))
      }
      const path = GH_READS.find((words) => words.every((word, index) => args[index] === word))
      if (!path) {
        return undefined
      }
      const rest = args.slice(path.length)
      return rest.some((word) => REFUSED_ARGUMENTS.gh(word)) || !ghStaysOnGitHub(rest)
        ? notARead('"gh ' + path.join(' ') + '" was given a flag or host this run may not use')
        : null
    }
    default:
      return undefined
  }
}

// Shared with the mirrored decision, which calls it for a part it refuses.
function refusalFor(part, refusal, count) {
  const selector = SELECTOR_FLAG.exec(part)?.[0]
  if (selector) {
    // Named by the flag alone: no refusal may echo the part, or the word a shell check quotes.
    return notARead('"' + selector + '" makes this more than a read of this Orca')
  }
  return count > 1 ? refusal + ' Refused part: ' + (part || '(empty)') : refusal
}

// The gate's answer: the mirrored decision, part by part, with the reads above added.
function gateRefusal(command) {
  if (process.platform === 'win32') {
    return lookAroundCommandRefusal(command)
  }
  const unwrapped = unwrapShell(command)
  const characters = characterRefusal(unwrapped)
  if (characters !== null) {
    return characters
  }
  const parts = chainParts(plainQuotes(unwrapped))
  for (const part of parts) {
    const read = part.replace(SHORTENED, '')
    const extra = extraReadRefusal(read)
    const refusal =
      extra === undefined ? partRefusal(read.replace(GIT_DIRECTORY, 'git'), 'bash') : extra
    if (refusal !== null) {
      return refusalFor(part, refusal, parts.length)
    }
  }
  return null
}`

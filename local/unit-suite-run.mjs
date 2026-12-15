// Runs the unit suite and its isolation re-runs, and reports what each step did: every spawn the
// gate makes, kept apart from `gate-unit.mjs`, which decides what the resulting report means. Why
// apart: that file is at its line budget, and the exit composition is what a test has to reach.
import { spawn, spawnSync } from 'node:child_process'
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { join, resolve } from 'node:path'
import { NO_RERUN, rerunReportsFor } from './unit-gate-judgement.mjs'

const ROOT = resolve(import.meta.dirname, '..')
/** Why this switch: the unit and PR workflows set it, and it is what makes `config/vitest.config.ts`
 *  apply upstream's `UNIT_EXCLUDE` instead of `defaultExclude`. */
const UNIT_LANE_ENV = { ORCA_BALANCE_UNIT_SHARDS: '1' }
/** Why: `config/vitest.config.ts` records dependencies only when `CI` is unset, so upstream's lane runs
 *  without it. With it on, an upstream fire-and-forget `import()` still pending when a file ends is
 *  reported as `EnvironmentTeardownError: Cannot load …` against the next file (LOCAL-PATCHES.md,
 *  2026-10-25 sync). Narrower than setting `CI`, which other suites read for their own behaviour. */
const UNIT_LANE_ARGS = ['--experimental.recordDependencies=false']
/** Why: an agent session inherits the app's own WSL gate state, and `isWslHostsServing` trusts an
 *  inherited value over the gate env. The store's fail-closed cases then invert and their three tests
 *  red — reproduced in isolation, green with this var cleared. A verdict must not depend on which
 *  shell started the gate, so the suite runs in a neutral gate. */
const INHERITED_APP_ENV = [
  'ORCA_WSL_HOSTS_GATE_STATE',
  'ORCA_INTERNAL_WSL_HOSTS',
  // Why: a pane exports this, and the codex-shell preflight then adds an SSH-marker flag that two
  // exact-args cases assert against — a red about the pane, not the tree (see LOCAL-PATCHES.md).
  'ORCA_REMOTE_VIEWER_CLIPBOARD',
  // Why: under a test runner Node treats a nested `node --test` as recursive, prints "skipping running
  // files" and exits 0, so a failing suite would read as a pass — the one thing a gate must never do.
  'NODE_TEST_CONTEXT'
]
/** `local/` is outside `UNIT_INCLUDE` by upstream's definition, so nothing else would run these. */
const FORK_TEST_TIMEOUT_MS = 5 * 60 * 1000
const RUN_VITEST = join(
  ROOT,
  'config',
  'scripts',
  'test-runtime',
  'execution-policy',
  'run-vitest.mjs'
)
/** Why a stall deadline: one hanging test file made the 2026-12 suite never exit — 5,185 files
 *  reported, one absent, no report written. Ten quiet minutes is far past any file's real gap and
 *  far short of the hours the hang cost. */
export const DEFAULT_STALL_MS = 10 * 60 * 1000
const HEARTBEAT_MS = 15 * 1000
const KILL_GRACE_MS = 10 * 1000
const PREPARATION_STALL_MS = 30 * 60 * 1000
const WATCHDOG_GRACE_MS = 30 * 1000
const WATCHDOG_FLAG = '--watchdog'
let stepCounter = 0

function childEnv(env) {
  // Why the merge rather than a bare env: PATH and the Bun pin have to survive the overlay.
  const merged = env ? { ...process.env, ...env } : { ...process.env }
  for (const name of INHERITED_APP_ENV) {
    delete merged[name]
  }
  return merged
}

/**
 * Run one step under a watchdog child that owns the deadline AND the process tree.
 *
 * Why not `spawnSync(..., { timeout })`: that kills only the direct child. Vitest's workers and
 * their bun children outlive it, so a timed-out gate left a 57 GB worker spinning for 23 hours and
 * poisoned every later measurement. The watchdog starts the step in its own process group and
 * signals the group on deadline or stall, and it prints a heartbeat so the run can never look like
 * a silent hang again.
 */
function runStep(label, program, args, logPath, timeoutMs, env, stallMs = DEFAULT_STALL_MS) {
  process.stderr.write(`gate-unit: ${label}\n`)
  const started = Date.now()
  stepCounter += 1
  const outcomePath = `${logPath}.outcome-${String(stepCounter)}.json`
  rmSync(outcomePath, { force: true })
  const result = spawnSync(
    process.execPath,
    [
      import.meta.filename,
      WATCHDOG_FLAG,
      '--label',
      label,
      '--log',
      logPath,
      '--outcome',
      outcomePath,
      '--timeout-ms',
      String(timeoutMs),
      '--stall-ms',
      String(Math.min(stallMs, timeoutMs)),
      '--',
      program,
      ...args
    ],
    {
      cwd: ROOT,
      env: childEnv(env),
      stdio: ['ignore', 'inherit', 'inherit'],
      timeout: timeoutMs + WATCHDOG_GRACE_MS,
      killSignal: 'SIGKILL'
    }
  )
  let outcome = null
  if (existsSync(outcomePath)) {
    try {
      outcome = JSON.parse(readFileSync(outcomePath, 'utf8'))
    } catch {
      // A damaged outcome file falls back to the spawn result below.
    }
    rmSync(outcomePath, { force: true })
  }
  const timedOut = outcome
    ? Boolean(outcome.timedOut)
    : result.error?.code === 'ETIMEDOUT' || result.signal === 'SIGKILL'
  const stalled = Boolean(outcome?.stalled)
  const error = outcome
    ? (outcome.error ?? null)
    : timedOut
      ? null
      : (result.error?.message ?? null)
  // Why the error: a spawn that never started (ENOENT, EACCES) has a null status, which would
  // otherwise read as a clean exit of zero. `timedOut` is the one error that has its own outcome.
  return {
    status: outcome ? (outcome.status ?? null) : result.status,
    timedOut,
    stalled,
    error,
    elapsedMs: Date.now() - started
  }
}

/** The watchdog entry point: spawn the step in its own group, watch its log, kill the tree. */
async function watchdogMain() {
  const options = {}
  let index = 3
  while (index < process.argv.length) {
    const arg = process.argv[index]
    if (arg === '--') {
      index += 1
      break
    }
    options[arg.replace(/^--/, '')] = process.argv[index + 1]
    index += 2
  }
  const program = process.argv[index]
  const programArgs = process.argv.slice(index + 1)
  const timeoutMs = Number(options['timeout-ms'])
  const stallMs = Number(options['stall-ms'])
  const { label = 'step', log, outcome } = options
  const started = Date.now()
  const parentPid = process.ppid
  let timedOut = false
  let stalled = false
  let settled = false
  let size = -1
  let lastChange = started
  let lastBeat = started
  let logFd = -1
  let timer = null
  const writeOutcome = (record) => {
    try {
      writeFileSync(outcome, JSON.stringify(record))
    } catch {
      // The parent falls back to its own spawn result when this file is absent.
    }
  }
  const finish = (record) => {
    if (settled) {
      return
    }
    settled = true
    if (timer) {
      clearInterval(timer)
    }
    // Why an extra group kill: workers left behind by a step that exited cleanly still hold its group.
    if (process.platform !== 'win32' && child?.pid) {
      try {
        process.kill(-child.pid, 'SIGKILL')
      } catch {
        // no group left to kill
      }
    }
    if (logFd >= 0) {
      closeSyncSafe(logFd)
    }
    writeOutcome({ ...record, timedOut, stalled, elapsedMs: Date.now() - started })
    process.exit(0)
  }
  let child
  try {
    logFd = openSync(log, 'a')
    child = spawn(program, programArgs, {
      cwd: process.cwd(),
      env: process.env,
      detached: process.platform !== 'win32',
      stdio: ['ignore', logFd, logFd]
    })
  } catch (error) {
    finish({ status: null, signal: null, error: error.message })
    return
  }
  child.on('error', (error) => finish({ status: null, signal: null, error: error.message }))
  child.on('close', (status, signal) => finish({ status, signal, error: null }))
  const killTree = () => {
    if (!child.pid) {
      return
    }
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
      try {
        child.kill('SIGKILL')
      } catch {
        // already gone
      }
    } else {
      try {
        process.kill(-child.pid, 'SIGKILL')
      } catch {
        try {
          child.kill('SIGKILL')
        } catch {
          // already gone
        }
      }
    }
    // Why: a grandchild that escaped the group keeps the pipe open, so close may never arrive.
    setTimeout(() => {
      writeOutcome({
        status: child.exitCode,
        signal: null,
        error: null,
        timedOut,
        stalled,
        elapsedMs: Date.now() - started
      })
      if (logFd >= 0) {
        closeSyncSafe(logFd)
      }
      process.exit(0)
    }, KILL_GRACE_MS).unref()
  }
  const abort = (signal) => {
    settled = true
    killTree()
    writeOutcome({
      status: null,
      signal,
      error: `interrupted by ${signal}`,
      timedOut,
      stalled,
      elapsedMs: Date.now() - started
    })
    if (logFd >= 0) {
      closeSyncSafe(logFd)
    }
    process.exit(1)
  }
  // Why: the step is detached, so a terminal Ctrl-C no longer reaches it; the watchdog is the owner
  // and must take the group with it. Why an outcome and a non-zero exit: an interrupted step must
  // never read as a clean pass.
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => abort(signal))
  }
  timer = setInterval(() => {
    const now = Date.now()
    // Why: a queue cancel kills gate-unit only, and spawnSync cannot run a handler while blocked.
    if (process.ppid !== parentPid) {
      abort('parent-exit')
    }
    let current = size
    try {
      current = statSync(log).size
    } catch {
      // The log is created before the child starts; a missing one is just no progress.
    }
    if (current !== size) {
      size = current
      lastChange = now
    }
    if (!timedOut && !stalled && now - started > timeoutMs) {
      timedOut = true
      killTree()
    } else if (!timedOut && !stalled && now - lastChange > stallMs) {
      stalled = true
      killTree()
    }
    if (now - lastBeat >= HEARTBEAT_MS) {
      lastBeat = now
      const elapsed = Math.round((now - started) / 1000)
      const quiet = Math.round((now - lastChange) / 1000)
      process.stderr.write(
        `gate-unit: ${label}: running ${elapsed}s, log ${current} B, quiet ${quiet}s\n`
      )
    }
  }, 1000)
}

if (
  process.argv[1] &&
  process.argv[2] === WATCHDOG_FLAG &&
  resolve(process.argv[1]) === import.meta.filename
) {
  watchdogMain()
}

export function runSuite(
  { reportPath, logPath, timeoutMs, stallMs = DEFAULT_STALL_MS, vitestArgs, forkTests },
  { forkProgram = process.execPath } = {}
) {
  writeFileSync(logPath, '')
  let elapsedMs = 0
  let forkTestsPassed = true
  {
    // Why first: it costs a second and its failure would invalidate any verdict the suite produced.
    // Why its own deadline: a hung sync test must not cost the suite's whole hour before it starts.
    const forkStep =
      forkTests.length === 0
        ? { status: 0, timedOut: false, stalled: false, elapsedMs: 0 }
        : runStep(
            'fork-local tests',
            // Why a parameter: a spawn that never starts (ENOENT) is the one failure a test cannot reach
            // while the program is `process.execPath`.
            forkProgram,
            ['--test', ...forkTests],
            logPath,
            Math.min(timeoutMs, FORK_TEST_TIMEOUT_MS),
            undefined,
            stallMs
          )
    elapsedMs += forkStep.elapsedMs
    if (forkStep.stalled) {
      return { outcome: 'stalled', elapsedMs, forkTestsPassed: false }
    }
    if (forkStep.timedOut) {
      return { outcome: 'timed-out', elapsedMs, forkTestsPassed: false }
    }
    if (forkStep.error) {
      return {
        outcome: `fork-local tests could not run: ${String(forkStep.error)}`,
        elapsedMs,
        forkTestsPassed: false
      }
    }
    if (forkStep.status !== 0) {
      return { outcome: 'fork-local tests failed', elapsedMs, forkTestsPassed: false }
    }
    // Why objects: a heterogeneous tuple array widens `label` to `string | string[]` under the
    // fork's type-aware lint, which then rejects it inside the failure template.
    for (const preparation of [
      { label: 'build:packages', program: 'pnpm', args: ['run', 'build:packages'] },
      {
        label: 'ensure native runtime',
        program: 'node',
        args: [
          join(
            ROOT,
            'config',
            'scripts',
            'native-build',
            'node-addons',
            'ensure-native-runtime.mjs'
          ),
          '--runtime=node'
        ]
      }
    ]) {
      const step = runStep(
        preparation.label,
        preparation.program,
        preparation.args,
        logPath,
        timeoutMs,
        undefined,
        Math.max(stallMs, PREPARATION_STALL_MS)
      )
      elapsedMs += step.elapsedMs
      if (step.stalled) {
        return { outcome: 'stalled', elapsedMs, forkTestsPassed }
      }
      if (step.timedOut) {
        return { outcome: 'timed-out', elapsedMs, forkTestsPassed }
      }
      if (step.error) {
        return {
          outcome: `${preparation.label} could not run: ${String(step.error)}`,
          elapsedMs,
          forkTestsPassed
        }
      }
      if (step.status !== 0) {
        return { outcome: `${preparation.label} failed`, elapsedMs, forkTestsPassed }
      }
    }
    // Why the cap line: the doubling this gate once showed (2,575 s against a 1,400 s baseline) was
    // a worker cap inherited from the shell, and a run log that named it would have said so in one
    // line instead of a per-file concurrency reconstruction.
    if (process.env.VITEST_MAX_WORKERS !== undefined) {
      process.stderr.write(`gate-unit: VITEST_MAX_WORKERS=${process.env.VITEST_MAX_WORKERS}\n`)
    }
    const suite = runStep(
      'full unit suite',
      'node',
      [
        RUN_VITEST,
        'run',
        '--config',
        'config/vitest.config.ts',
        '--reporter=default',
        '--reporter=json',
        `--outputFile.json=${reportPath}`,
        ...UNIT_LANE_ARGS,
        ...vitestArgs
      ],
      logPath,
      timeoutMs,
      UNIT_LANE_ENV,
      stallMs
    )
    elapsedMs += suite.elapsedMs
    if (suite.stalled) {
      return { outcome: 'stalled', elapsedMs, forkTestsPassed }
    }
    if (suite.timedOut) {
      return { outcome: 'timed-out', elapsedMs, forkTestsPassed }
    }
    if (suite.error) {
      return {
        outcome: `the full unit suite could not run: ${String(suite.error)}`,
        elapsedMs,
        forkTestsPassed
      }
    }
    return { outcome: 'complete', status: suite.status, elapsedMs, forkTestsPassed }
  }
}

function closeSyncSafe(fd) {
  try {
    closeSync(fd)
  } catch {
    // The descriptor is already closed when a step threw before the suite started.
  }
}

/**
 * One isolated re-run of every unexpected file in a single Vitest invocation, reported per file as
 * the tests that passed and failed inside it. Batched so N failing files pay one cold start instead
 * of N serial ones; each file still runs in its own worker, and the report is filtered by exact
 * path, so the per-file attribution of a serial re-run is unchanged.
 *
 * Why per test rather than per file: the file's own allowlisted reds still fail when it re-runs with
 * its siblings, so "the file exited non-zero" cannot tell a load flake from a real break once entries
 * are named. A missing report is not evidence of anything, so it reads as "every failure reproduced".
 */
export function rerunIsolation(files, dir, timeoutMs, stallMs = DEFAULT_STALL_MS) {
  if (files.length === 0) {
    return new Map()
  }
  const reportPath = join(dir, 'isolation-report.json')
  const logPath = join(dir, 'isolation.log')
  const step = runStep(
    `isolation re-run ${files.length} file(s)`,
    'node',
    [
      RUN_VITEST,
      'run',
      '--config',
      'config/vitest.config.ts',
      // Why the default reporter too: json writes to the output file, leaving the log silent and
      // tripping the watcher's stall deadline on a slow but healthy isolation run.
      '--reporter=default',
      '--reporter=json',
      `--outputFile.json=${reportPath}`,
      ...UNIT_LANE_ARGS,
      ...files
    ],
    logPath,
    timeoutMs,
    UNIT_LANE_ENV,
    stallMs
  )
  if (step.timedOut || step.stalled || !existsSync(reportPath)) {
    return new Map(files.map((file) => [file, NO_RERUN]))
  }
  try {
    return rerunReportsFor(JSON.parse(readFileSync(reportPath, 'utf8')), files)
  } catch {
    // Why not readJsonFile: that exits the process, losing the summary this verdict is for.
    return new Map(files.map((file) => [file, NO_RERUN]))
  }
}

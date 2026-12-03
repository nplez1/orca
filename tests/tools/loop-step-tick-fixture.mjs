import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** §4's item: one working dispatch link, owned by the bot a tick is run as. */
export function dispatchedItem({ startedAt = Date.now() - 30 * 60_000 } = {}) {
  return {
    number: 12,
    title: 'feat: a branch',
    description: 'Why: because.',
    status: 'in_progress',
    doneMeans: 'auto',
    version: 5,
    lastActivityAt: Date.now(),
    owner: { botId: 'b1', name: 'Hermes' },
    links: [{ kind: 'dispatch', ref: 'dispatch:abc', state: 'working', startedAt }]
  }
}

/**
 * An environment with git's own variables dropped. Why: `GIT_DIR` and its siblings are exported to hooks and to
 * `submodule foreach`, and a tick that inherits one reads the repository they name rather than its cwd — the
 * leak this fixture exists to close — while a commit made with `GIT_DIR` set writes into that repository.
 */
function withoutGitEnv(env) {
  const clean = { ...env }
  for (const key of Object.keys(clean)) {
    if (key.startsWith('GIT_')) {
      delete clean[key]
    }
  }
  return clean
}

/**
 * A repository of its own for a tick to run in. Why: a tick resolves HEAD and every store keyed by it from the
 * checkout it runs in — the unit verdicts (`orca-gate`), the lint markers (`orca-lint`) and the recorded review
 * verdicts (`orca-review-verdicts`) — so a red verdict, a lint marker or a clean review this machine wrote for
 * its own HEAD decides the item before the row under test is read. A fresh repository holds none of them, and
 * its head is a real commit, so a §5 disposition still reads a real (empty) diff.
 */
export function stubRepo(dir) {
  const repo = join(dir, 'repo')
  mkdirSync(join(repo, 'local'), { recursive: true })
  // The tick hashes this file and base-repro reads it at the merge base, so it has to exist in the commit.
  writeFileSync(join(repo, 'local', 'unit-known-red.json'), '[]\n')
  const git = (...args) =>
    execFileSync('git', args, {
      cwd: repo,
      encoding: 'utf8',
      env: withoutGitEnv(process.env)
    }).trim()
  // Neither a template directory's hooks nor the fork's own can run on this commit, and a global
  // `core.excludesFile` cannot empty it.
  const isolated = ['-c', `core.hooksPath=${join(dir, 'no-hooks')}`, '-c', 'commit.gpgsign=false']
  const author = ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid']
  git('-c', 'init.defaultBranch=main', 'init', '-q', '--template=', '.')
  git('add', '-f', '-A')
  git(...isolated, ...author, 'commit', '-q', '-m', 'fixture base')
  // The base `changedFilesAgainst` diffs against: a real, empty diff rather than an unreadable one.
  git(...author, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
  return { dir: repo, head: git('rev-parse', 'HEAD') }
}

/**
 * The child environment for a tick under test, with its own bot-system state root. Why: `readHold` falls back to
 * `~/.orca-np/bot-system/hold.json`, so a global hold set on this machine makes `any-hold` win and fails these
 * tests for a reason that has nothing to do with the code — the state root has to be the test's own.
 */
export function tickEnv(loopDir) {
  return {
    ...withoutGitEnv(process.env),
    ORCA_BOT_STATE_ROOT: join(loopDir, 'bot-system')
  }
}

/**
 * A stand-in for `orca-np` answering the calls a tick makes, recording what it was asked. Why a real
 * subprocess: the dispatch and the mail are argv this code builds, and a stub is the only way to assert
 * them without a bot — and the last time this test was missing, a stdin option that hangs on the real CLI
 * went unnoticed. A `fail-send` file in `dir` makes the mail refuse, which is the failure the intent
 * record exists for.
 */
export function stubTick(dir, board) {
  writeFileSync(join(dir, 'board.json'), JSON.stringify({ ok: true, result: board }))
  writeFileSync(
    join(dir, 'worker.json'),
    JSON.stringify({
      ok: true,
      result: {
        dispatch: { id: 'dispatch:abc', status: 'running' },
        worker: { state: 'working' },
        projection: {
          liveness: { verdict: 'live' },
          evidence: { lastObservedAt: Date.now() - 25 * 60_000 }
        }
      }
    })
  )
  const cli = join(dir, 'orca-tick.sh')
  writeFileSync(
    cli,
    `#!/bin/bash
echo "$2" >> '${dir}/calls.log'
case "$2" in
  item) cat '${dir}/board.json' ;;
  send) { printf '%s\\n' "$*"; cat; printf -- '---\\n'; } >> '${dir}/send.log'; if [ -f '${dir}/fail-send' ]; then echo '{"ok":false,"error":{"code":"refused","message":"the mail was refused"}}'; exit 1; fi; echo '{"ok":true,"result":{}}' ;;
  worker-start) { printf '%s\\n' "$*"; cat; } > '${dir}/worker.log'; echo '{"ok":true,"result":{"dispatchId":"dispatch:new"}}' ;;
  worker-stop) echo '{"ok":true,"result":{}}' ;;
  worker-show) cat '${dir}/worker.json' ;;
  *) echo '{"ok":false,"error":{"code":"unexpected","message":"unexpected call"}}'; exit 1 ;;
esac
`
  )
  chmodSync(cli, 0o755)
  return cli
}

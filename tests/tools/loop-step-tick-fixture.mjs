import { chmodSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * The child environment for a tick under test, with its own bot-system state root. Why: `readHold` falls back to
 * `~/.orca-np/bot-system/hold.json`, so a global hold set on this machine makes `any-hold` win and fails these
 * tests for a reason that has nothing to do with the code — the state root has to be the test's own.
 */
export function tickEnv(loopDir) {
  return { ...process.env, ORCA_BOT_STATE_ROOT: join(loopDir, 'bot-system') }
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

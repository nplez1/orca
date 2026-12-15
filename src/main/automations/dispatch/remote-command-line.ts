// Why a type-only import back to the runner: the two shapes belong to it, and `import type` is erased,
// so this is not a runtime cycle.
import type { HostCommandRun, HostCommandTarget } from './command-runner'
import { quotePosixShell } from '../../../shared/shell/launch/shell-argument-quoting'

/** The remote line: a login run asks the host's own shell, so the login files are read there too. */
export function remoteCommandLine(
  run: HostCommandRun,
  target: Extract<HostCommandTarget, { type: 'ssh' }>
): string {
  // /bin/sh expands $SHELL, since the account's own shell may not read `${SHELL:-…}`.
  const line =
    run.shell === 'login'
      ? `/bin/sh -c ${quotePosixShell(`exec "\${SHELL:-/bin/sh}" -lc ${quotePosixShell(run.command.command)}`)}`
      : run.command.command
  // Its own statement: after `cd … &&`, a command's `||` branch would run in the wrong directory.
  return `cd ${quotePosixShell(target.cwd)} || exit 1\n${line}`
}

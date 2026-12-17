import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { wslInteropRecoveryScript } from './wsl-cli-scripts'

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup()
  }
})

async function listenAt(path: string): Promise<void> {
  const server: Server = createServer()
  await new Promise<void>((resolve) => server.listen(path, resolve))
  cleanups.push(() => server.close())
}

describe.skipIf(process.platform === 'win32')('WSL CLI interop recovery', () => {
  // #65477: stock Fedora WSL ships no awk; the ancestor walk reads PPid with builtins.
  it.each([
    ['with awk', ''],
    ['without awk', 'awk() { return 127; };']
  ])('finds the nearest ancestor session socket %s', async (_label, shadow) => {
    // Short root: unix socket paths are limited to about 100 bytes.
    const root = mkdtempSync(join(tmpdir(), 'oi-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const proc = join(root, 'p')
    const run = join(root, 'r')
    mkdirSync(run)
    // fork-comment-ok: this test is upstream's; the fake ancestor pids are derived from the
    // shell's own pid because a fixed pid the shell happens to hold turns the walk into a
    // self-cycle that loops for ever, and a synchronous exec cannot be timed out.
    const shell = spawn('bash', [], { stdio: ['pipe', 'pipe', 'pipe'] })
    cleanups.push(() => shell.kill('SIGKILL'))
    let stderr = ''
    shell.on('error', (error) => {
      stderr += error.message
    })
    shell.stdin.on('error', (error) => {
      stderr += error.message
    })
    const shellPid = shell.pid
    if (shellPid === undefined) {
      throw new Error(`bash did not start${stderr}`)
    }
    const parentPid = shellPid + 1
    const grandparentPid = shellPid + 2
    const fartherPid = shellPid + 3
    for (const [pid, parent] of [
      [String(parentPid), String(grandparentPid)],
      [String(grandparentPid), String(fartherPid)],
      [String(fartherPid), '1']
    ]) {
      mkdirSync(join(proc, pid), { recursive: true })
      writeFileSync(
        join(proc, pid, 'status'),
        `Name:\tsh\nUmask:\t0022\nPPid:\t${parent}\nTracerPid:\t0\n`
      )
    }
    // The grandparent's session, not the farther one, carries this process's identity.
    await listenAt(join(run, `${grandparentPid}_interop`))
    await listenAt(join(run, `${fartherPid}_interop`))
    const script = [
      'set -euo pipefail',
      shadow,
      `mkdir -p "${proc}/$$"; printf 'Name:\\tbash\\nPPid:\\t${parentPid}\\n' > "${proc}/$$/status"`,
      'unset WSL_INTEROP',
      wslInteropRecoveryScript(proc, run),
      'printf %s "${WSL_INTEROP:-none}"'
    ].join('\n')
    let stdout = ''
    shell.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk
    })
    shell.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk
    })
    const closed = new Promise<number | null>((resolve) =>
      shell.on('close', (code) => resolve(code))
    )
    shell.stdin.end(script)
    expect(await closed, stderr).toBe(0)
    expect(stdout).toBe(`${run}/${grandparentPid}_interop`)
  })
})

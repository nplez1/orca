// The adapter, against a stub `gh` on PATH: the readiness line, a spawn that never ran, the redacted
// URL, and a kill that ends the child. No account and no network — `gh` here is a script that behaves
// like the extension on its worst days. Waits are on the child's own signals, never on the wall clock.
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { processGroupExists } from '@orca/process-host/process-tree-termination'
import { spawnGhWebhookForward, type GhForwarderChild } from './gh-forwarder-supervisor'

const TOKEN = 'secret-token-value'
const URL = `http://127.0.0.1:43000/hook/wh_ingress00000000/${TOKEN}`

let binDir: string
let stateDir: string
let restorePath: string | undefined
const children: GhForwarderChild[] = []

function stubGh(script: string): void {
  const path = join(binDir, 'gh')
  writeFileSync(path, `#!/bin/sh\n${script}\n`)
  chmodSync(path, 0o755)
}

beforeEach(() => {
  binDir = mkdtempSync(join(tmpdir(), 'orca-gh-stub-'))
  // Where a stub records what happened to it; the assertions read these instead of sleeping.
  stateDir = mkdtempSync(join(tmpdir(), 'orca-gh-state-'))
  restorePath = process.env.PATH
  process.env.PATH = `${binDir}:${restorePath ?? ''}`
})

afterEach(() => {
  for (const child of children.splice(0)) {
    child.kill()
  }
  process.env.PATH = restorePath
  rmSync(binDir, { recursive: true, force: true })
  rmSync(stateDir, { recursive: true, force: true })
})

const settled = (child: GhForwarderChild) =>
  new Promise<{ code: number | null; stderr: string | null }>((resolve) => {
    child.onExit(resolve)
  })

/** Readiness or death, whichever the child reports: no timer, and a child that died never got there. */
function readiness(child: GhForwarderChild): Promise<'ready' | 'exited'> {
  return new Promise((resolve) => {
    let done = false
    child.onReady?.(() => {
      if (!done) {
        done = true
        resolve('ready')
      }
    })
    void settled(child).then(() => {
      if (!done) {
        done = true
        resolve('exited')
      }
    })
  })
}

const spawn = (repo = 'nplez1/orca'): GhForwarderChild => {
  const child = spawnGhWebhookForward(repo, URL)
  children.push(child)
  return child
}

/** POSIX only: the stub is a shell script, and the group kill needs a POSIX process group. */
const posixOnly = process.platform === 'win32' ? describe.skip : describe

posixOnly('the real forwarder, against a stub gh', () => {
  it('is ready on the extension’s own streaming line, not on its error', async () => {
    // An error line mentioning the URL first, then the line the extension prints when it is up.
    stubGh(
      [
        'echo "error forwarding event: dial tcp $5: refused" >&2',
        'echo "Forwarding Webhook events from nplez1/orca to $5" >&2',
        'sleep 30'
      ].join('\n')
    )
    expect(await readiness(spawn())).toBe('ready')
  })

  it('is ready when the line arrives on stdout instead, which the binary does not advertise', async () => {
    // Nothing may assume which stream carries it: the extension ships as a binary, so the host reads
    // both — and a piped stream nobody drains would block the child once its buffer filled.
    stubGh('echo "Forwarding Webhook events from nplez1/orca to $5"\nsleep 30')
    expect(await readiness(spawn())).toBe('ready')
  })

  it('is ready for a repo named like a failure, because the veto is for the line’s own words', async () => {
    // Everything after " from " is the repo, then the URL: reading the veto across the whole line left
    // every repo named owner/failover or owner/error-pages without readiness, and so without an id.
    stubGh('echo "Forwarding Webhook events from nplez1/failover to $5"\nsleep 30')
    expect(await readiness(spawn('nplez1/failover'))).toBe('ready')
  })

  it('never becomes ready while it only reports failures, and settles with the reason', async () => {
    stubGh('echo "error: could not open a webhook" >&2\nexit 1')
    const child = spawn()
    expect(await readiness(child)).toBe('exited')
    const detail = await settled(child)
    expect(detail.stderr ?? '').toContain('could not open a webhook')
  })

  it('settles a spawn that never ran, rather than waiting for an exit that never comes', async () => {
    // A PATH with nothing on it: nothing to resolve, so Node reports `error` and no `exit`.
    process.env.PATH = stateDir
    const detail = await settled(spawn())
    expect(detail.stderr ?? '').toMatch(/ENOENT|not found|no such file/i)
  })

  it('redacts the ingress URL out of the child’s own words', async () => {
    stubGh('echo "error forwarding event: POST $5 failed" >&2\nexit 1')
    const detail = await settled(spawn())
    expect(detail.stderr ?? '').toContain('--url=<redacted>')
    expect(detail.stderr ?? '').not.toContain(TOKEN)
    expect(detail.code).toBe(1)
  })

  it('kills the process group, and reports no death it caused', async () => {
    stubGh(['sleep 30 &', 'wait'].join('\n'))
    const child = spawn()
    let reported: { code: number | null } | null = null
    child.onExit((detail) => {
      reported = detail
    })
    const pid = child.pid
    expect(pid).toBeGreaterThan(0)
    child.kill()
    // The wait is on the kernel's answer for that process group, not on elapsed time.
    await vi.waitFor(() => expect(processGroupExists(pid!)).toBe(false), { timeout: 15_000 })
    expect(reported).toBeNull()
  })
})

// The adapter, against a stub `gh` on PATH: the readiness line, a spawn that never ran, the redacted
// URL, and a kill that ends the child. No account and no network — `gh` here is a script that behaves
// like the extension on its worst days.
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { spawnGhWebhookForward, type GhForwarderChild } from './gh-forwarder-supervisor'

const TOKEN = 'secret-token-value'
const URL = `http://127.0.0.1:43000/hook/wh_ingress00000000/${TOKEN}`
/** A readiness that has not arrived by now is the timeout path, which is a different test. */
const READY_WAIT_MS = 5_000

let binDir: string
let restorePath: string | undefined
const children: GhForwarderChild[] = []

function stubGh(script: string): void {
  const path = join(binDir, 'gh')
  writeFileSync(path, `#!/bin/sh\n${script}\n`)
  chmodSync(path, 0o755)
}

beforeEach(() => {
  binDir = mkdtempSync(join(tmpdir(), 'orca-gh-stub-'))
  restorePath = process.env.PATH
  process.env.PATH = `${binDir}:${restorePath ?? ''}`
})

afterEach(() => {
  for (const child of children.splice(0)) {
    child.kill()
  }
  process.env.PATH = restorePath
  rmSync(binDir, { recursive: true, force: true })
})

const settle = (child: GhForwarderChild) =>
  new Promise<{ code: number | null; stderr: string | null }>((resolve) => {
    child.onExit(resolve)
  })

/** Whether it says it is streaming, within a bound; false is "it never did". */
const becameReady = (child: GhForwarderChild) =>
  new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), READY_WAIT_MS)
    child.onReady?.(() => {
      clearTimeout(timer)
      resolve(true)
    })
  })

function spawn(repo = 'nplez1/orca'): GhForwarderChild {
  const child = spawnGhWebhookForward(repo, URL)
  children.push(child)
  return child
}

/** POSIX only: the stub is a shell script, and the group kill needs a POSIX process group. */
const posixOnly = process.platform === 'win32' ? describe.skip : describe

posixOnly('the real forwarder, against a stub gh', () => {
  it('is ready only once gh says it is streaming, not when it prints an error', async () => {
    // An error line mentioning the URL, then the line the extension itself prints when it is up.
    stubGh(
      [
        'echo "error forwarding event: dial tcp $5: refused" >&2',
        'sleep 1',
        'echo "Forwarding Webhook events from nplez1/orca to $5" >&2',
        'sleep 30'
      ].join('\n')
    )
    const child = spawn()
    expect(await becameReady(child)).toBe(true)
    // A kill is the caller's decision: it ends the child without reporting a death to restart from.
    child.kill()
  })

  it('is never ready while it only reports failures', async () => {
    stubGh('echo "error: could not open a webhook" >&2\nsleep 30')
    expect(await becameReady(spawn())).toBe(false)
  })

  it('settles a spawn that never ran, rather than waiting for an exit that never comes', async () => {
    // A PATH with nothing on it: nothing to resolve, so Node reports `error` and no `exit`.
    process.env.PATH = binDir
    const detail = await settle(spawn())
    expect(detail.stderr ?? '').toMatch(/ENOENT|not found|no such file/i)
  })

  it('redacts the ingress URL out of the child’s own words', async () => {
    stubGh('echo "error forwarding event: POST $5 failed" >&2\nexit 1')
    const detail = await settle(spawn())
    expect(detail.stderr ?? '').toContain('--url=<redacted>')
    expect(detail.stderr ?? '').not.toContain(TOKEN)
    expect(detail.code).toBe(1)
  })

  it('ends the child when it is killed, without reporting a death it caused', async () => {
    stubGh('sleep 30')
    const child = spawn()
    let exited: { code: number | null } | null = null
    child.onExit((detail) => {
      exited = detail
    })
    child.kill()
    // The kill is the caller's decision, not a death to restart from.
    await new Promise((resolve) => setTimeout(resolve, 500))
    expect(exited).toBeNull()
  })
})

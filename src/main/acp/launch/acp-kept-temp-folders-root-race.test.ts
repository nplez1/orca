import type * as FsPromisesModule from 'node:fs/promises'
import { access, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

type Gate = {
  target: string
  mkdirDone: { promise: Promise<void>; resolve: () => void }
  resume: { promise: Promise<void>; resolve: () => void }
}

type RmWatch = {
  target: string
  done: { promise: Promise<void>; resolve: () => void }
}

type Hook = {
  prune: { target: string; armed: boolean }
  gate: Gate | null
  rmWatch: RmWatch | null
  events: string[]
}

// Prunes the shared kept temp root once where a concurrent release's rmdir can land (between the
// allocation's mkdir and mkdtemp), or pauses an allocation there to observe the release ordering.
const hook = vi.hoisted((): Hook => ({
  prune: { target: '', armed: false },
  gate: null,
  rmWatch: null,
  events: []
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromisesModule>()
  return {
    ...actual,
    mkdir: vi.fn(async (...args: Parameters<typeof actual.mkdir>) => {
      const result = await actual.mkdir(...args)
      const path = String(args[0])
      const gate = hook.gate
      if (gate && path === gate.target) {
        hook.gate = null
        gate.mkdirDone.resolve()
        await gate.resume.promise
      } else if (hook.prune.armed && path === hook.prune.target) {
        hook.prune.armed = false
        await actual.rmdir(hook.prune.target)
      }
      return result
    }),
    mkdtemp: vi.fn(async (...args: Parameters<typeof actual.mkdtemp>) => {
      hook.events.push('mkdtemp')
      return actual.mkdtemp(...args)
    }),
    rmdir: vi.fn(async (...args: Parameters<typeof actual.rmdir>) => {
      hook.events.push('rmdir')
      return actual.rmdir(...args)
    }),
    rm: vi.fn(async (...args: Parameters<typeof actual.rm>) => {
      const result = await actual.rm(...args)
      if (hook.rmWatch && String(args[0]) === hook.rmWatch.target) {
        hook.rmWatch.done.resolve()
        hook.rmWatch = null
      }
      return result
    })
  }
})

import { acpKeptTempRoot, allocateAcpKeptTempFolder } from './acp-kept-temp-folders'

const tempDirs: string[] = []
const daemon = { instance: 'd-1', pid: 1001, startedAtMs: 10_000 }
const exists = (path: string): Promise<boolean> =>
  access(path).then(
    () => true,
    () => false
  )

afterEach(async () => {
  hook.prune.armed = false
  hook.prune.target = ''
  hook.gate = null
  hook.rmWatch = null
  hook.events.length = 0
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 3 }))
  )
})

describe('acp-kept-temp-folders root race', () => {
  it('allocates a kept folder when a concurrent release removes the empty root between mkdir and mkdtemp', async () => {
    const dataDirectory = await mkdtemp(join(tmpdir(), 'orca-kept-root-race-'))
    const root = await acpKeptTempRoot(dataDirectory, 'antigravity')
    tempDirs.push(dataDirectory, root)
    hook.prune.target = root
    hook.prune.armed = true

    const folder = await allocateAcpKeptTempFolder({
      dataDirectory,
      agent: 'antigravity',
      daemon
    })

    expect(await exists(folder.path)).toBe(true)
    await folder.removeIfProvenExited(true)
    expect(await exists(folder.path)).toBe(false)
  })

  it('holds a release rmdir until the in-flight allocation of the same root has made its folder', async () => {
    const dataDirectory = await mkdtemp(join(tmpdir(), 'orca-kept-root-serial-'))
    const root = await acpKeptTempRoot(dataDirectory, 'antigravity')
    tempDirs.push(dataDirectory, root)
    const previous = await allocateAcpKeptTempFolder({
      dataDirectory,
      agent: 'antigravity',
      daemon
    })

    hook.events.length = 0
    const mkdirDone = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    hook.gate = { target: root, mkdirDone, resume }
    const rmDone = Promise.withResolvers<void>()
    hook.rmWatch = { target: previous.path, done: rmDone }

    const allocating = allocateAcpKeptTempFolder({
      dataDirectory,
      agent: 'antigravity',
      daemon
    })
    await mkdirDone.promise
    const releasing = previous.removeIfProvenExited(true)
    await rmDone.promise
    await new Promise((resolve) => setImmediate(resolve))

    resume.resolve()
    const next = await allocating
    await releasing

    expect(await exists(next.path)).toBe(true)
    expect(hook.events.indexOf('rmdir')).toBeGreaterThan(hook.events.indexOf('mkdtemp'))
  })
})

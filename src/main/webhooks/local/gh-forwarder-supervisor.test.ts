import { describe, expect, it } from 'vitest'
import {
  GH_FORWARD_BACKOFF_MS,
  GH_FORWARD_READY_MS,
  GH_FORWARD_STABLE_MS,
  GhForwarderSupervisor,
  type GhForwarderChild
} from './gh-forwarder-supervisor'

type FakeChild = GhForwarderChild & {
  repo: string
  killed: number
  /** It died by itself: `close`, after stderr drained. */
  die: (code?: number | null, stderr?: string | null) => void
  /** It never started: Node's `error` with no `exit` at all. */
  fail: (message: string) => void
  /** It said it is streaming. */
  ready: () => void
}

/** A harness: every child it hands out is controllable, and every timer waits for the test. */
function harness(
  url: string | null = 'http://127.0.0.1:43000/hook/wh_ingress00000000/token',
  options: {
    readonly hookIds?: readonly (number | null)[]
    readonly gatedDelete?: boolean
    readonly gatedRead?: boolean
    readonly deleteResults?: readonly boolean[]
  } = {}
) {
  const hookIds = [...(options.hookIds ?? [])]
  let now = 1_000_000
  const children: FakeChild[] = []
  const timers: { delayMs: number; run: () => void; cancelled: boolean }[] = []
  let ingress = url
  const deleted: { repo: string; id: number }[] = []
  const deleteResults: boolean[] = [...(options.deleteResults ?? [])]
  let releaseRead: (id: number | null) => void = () => {}
  let readGate: Promise<number | null> | null = null
  if (options.gatedRead) {
    readGate = new Promise<number | null>((resolve) => {
      releaseRead = resolve
    })
  }
  let releaseDelete: () => void = () => {}
  let deleteGate: Promise<void> | null = null
  if (options.gatedDelete) {
    deleteGate = new Promise<void>((resolve) => {
      releaseDelete = resolve
    })
  }
  const supervisor = new GhForwarderSupervisor({
    // The ids a forwarder reads back after it streams: the test says which, in order.
    readHookId: async () => (readGate === null ? (hookIds.shift() ?? null) : await readGate),
    deleteHook: async (repo, id) => {
      deleted.push({ repo, id })
      await deleteGate
      return deleteResults.shift() ?? true
    },
    spawn: (repo) => {
      const exits: ((detail: { code: number | null; stderr: string | null }) => void)[] = []
      const readies: (() => void)[] = []
      const child: FakeChild = {
        repo,
        killed: 0,
        die: (code = 0, stderr = null) => {
          for (const listener of exits.splice(0)) {
            listener({ code, stderr })
          }
        },
        fail: (message) => {
          // No exit follows an `error` event: this is the case that used to stay "running" forever.
          for (const listener of exits.splice(0)) {
            listener({ code: null, stderr: `${message}\n` })
          }
        },
        ready: () => {
          for (const listener of readies.splice(0)) {
            listener()
          }
        },
        onExit: (listener) => {
          exits.push(listener)
        },
        onReady: (listener) => {
          readies.push(listener)
        },
        kill: () => {
          child.killed += 1
        }
      }
      children.push(child)
      return child
    },
    url: () => ingress,
    now: () => now,
    setTimer: (run, delayMs) => {
      const timer = { delayMs, run, cancelled: false }
      timers.push(timer)
      return () => {
        timer.cancelled = true
      }
    }
  })
  const pending = () => timers.filter((timer) => !timer.cancelled)
  return {
    supervisor,
    children,
    deleted,
    release: () => releaseDelete(),
    releaseRead: (id: number | null) => releaseRead(id),
    /** The grace timer, which marks a silent child up without any streaming line. */
    runReadyTimer: () => {
      const timer = timers.find(
        (entry) => !entry.cancelled && entry.delayMs === GH_FORWARD_READY_MS
      )
      if (!timer) {
        throw new Error('no readiness timer was scheduled')
      }
      timer.cancelled = true
      timer.run()
    },
    timers,
    /** Time passing for the supervisor's own clock, not for a timer. */
    advance: (ms: number) => {
      now += ms
    },
    lastTimer: () => pending().findLast(() => true) ?? null,
    /** The restart timer, whatever waits behind it: the ready timer is cancelled on a death. */
    restartTimer: () => timers.filter((timer) => !timer.cancelled && !isReady(timer)),
    runLastTimer: () => {
      const timer = pending().findLast(() => true)
      if (!timer) {
        throw new Error('nothing was scheduled to restart')
      }
      timer.cancelled = true
      timer.run()
      return timer.delayMs
    },
    setUrl: (next: string | null) => {
      ingress = next
    }
  }
}

/** A stderr as the extension really writes it: cobra's usage follows the error, last. */
const DUPLICATE = [
  'Error: error creating webhook: HTTP 422: Validation Failed (https://api.github.com/repos/o/r/hooks)',
  'Hook already exists on this repository',
  'Usage:',
  '  forward --events=<types> [--url=<url>] [flags]',
  '',
  'Flags:',
  '  -U, --url string           Address of the local server to receive events.',
  ''
].join('\n')

/** One macrotask, so a resolved hook-id read or a settled pending clear has landed. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

/** A readiness timer is the one whose deadline is the child's, not the ladder's. */
const isReady = (timer: { delayMs: number }): boolean => timer.delayMs === GH_FORWARD_READY_MS

describe('a gh webhook forwarder that dies', () => {
  it('is restarted, with a backoff that grows and starts over once it has stayed up', () => {
    const test = harness()
    test.supervisor.reconcile(new Map([['nplez1/orca', 1]]))
    expect(test.children).toHaveLength(1)
    // Spawned is not running: `running` waits for the child to say it is streaming.
    expect(test.supervisor.states()).toMatchObject([{ status: 'starting', restarts: 0 }])
    test.children[0]!.ready()
    expect(test.supervisor.states()).toMatchObject([
      { repo: 'nplez1/orca', subscribers: 1, status: 'running', restarts: 0 }
    ])

    // It dies at once: the first relaunch waits the shortest step, and the next ones double.
    const delays: number[] = []
    for (let death = 0; death < 3; death += 1) {
      test.children.at(-1)!.die(1, 'HTTP 401: Bad credentials\n')
      expect(test.supervisor.states()[0]).toMatchObject({
        status: 'restarting',
        detail: 'HTTP 401: Bad credentials'
      })
      delays.push(test.runLastTimer())
      test.children.at(-1)!.ready()
    }
    expect(delays).toEqual(GH_FORWARD_BACKOFF_MS.slice(0, 3))
    expect(test.children).toHaveLength(4)
    expect(test.supervisor.states()[0]).toMatchObject({ status: 'running', restarts: 3 })

    // One that ran for a while before dying resets the ladder: a rare drop is not a broken switch.
    test.advance(GH_FORWARD_STABLE_MS)
    test.children.at(-1)!.die(1)
    expect(test.runLastTimer()).toBe(GH_FORWARD_BACKOFF_MS[0])
  })

  it('deletes its own leftover hook, and the retry waits for the delete', async () => {
    const test = harness(undefined, { hookIds: [41], gatedDelete: true })
    test.supervisor.reconcile(new Map([['nplez1/orca', 1]]))
    test.children[0]!.ready()
    // The id is read once the child streams: only then did the extension create the hook.
    await settle()
    test.children[0]!.die(1, DUPLICATE)

    // Its own id, not a sweep of the repo: another computer's hook would be the same URL.
    expect(test.deleted).toEqual([{ repo: 'nplez1/orca', id: 41 }])
    // The row shows the reason, not the flag list cobra prints after it.
    expect(test.supervisor.states()[0]?.detail).toMatch(/^Error: /)
    test.runLastTimer()
    await settle()
    // The delete has not landed, so nothing has been spawned over it.
    expect(test.children).toHaveLength(1)
    test.release()
    await settle()
    expect(test.children).toHaveLength(2)
  })

  it('never deletes a hook it did not create: it names the other forwarder', async () => {
    const test = harness(undefined, { hookIds: [null] })
    test.supervisor.reconcile(new Map([['nplez1/orca', 1]]))
    test.children[0]!.ready()
    await settle()
    test.children[0]!.die(1, DUPLICATE)

    expect(test.deleted).toEqual([])
    // It cannot know whose hook it is, so it says both possibilities and how out, and keeps retrying.
    expect(test.supervisor.states()[0]?.detail).toContain('already has a forwarder hook')
    expect(test.supervisor.states()[0]?.detail).toContain('gh api -X DELETE')
  })

  it('keeps the id when the delete fails, and tries that same id again', async () => {
    const test = harness(undefined, { hookIds: [41], deleteResults: [false, true] })
    test.supervisor.reconcile(new Map([['nplez1/orca', 1]]))
    test.children[0]!.ready()
    await settle()
    test.children[0]!.die(1, DUPLICATE)
    test.runLastTimer()
    await settle()
    // Dropping the id on failure made the next death claim "another computer" while the hook sat there,
    // so the same id is offered again instead.
    test.children.at(-1)!.die(1, DUPLICATE)
    expect(test.deleted).toEqual([
      { repo: 'nplez1/orca', id: 41 },
      { repo: 'nplez1/orca', id: 41 }
    ])
  })

  it('clears the hook its last child left, even when the next dies before it streams', async () => {
    const test = harness(undefined, { hookIds: [41] })
    test.supervisor.reconcile(new Map([['nplez1/orca', 1]]))
    test.children[0]!.ready()
    await settle()
    // The first child dies for its own reason after creating the hook; the restart never gets that far.
    test.children[0]!.die(1, 'Error: connection reset\n')
    test.runLastTimer()
    await settle()
    test.children.at(-1)!.die(1, DUPLICATE)

    expect(test.deleted).toEqual([{ repo: 'nplez1/orca', id: 41 }])
  })

  it('does not take an id from the grace timer, which runs without any streaming line', async () => {
    const test = harness(undefined, { hookIds: [41] })
    test.supervisor.reconcile(new Map([['nplez1/orca', 1]]))
    // Nothing streamed: the timer marks it up, and the hook on the repo may be anyone's.
    test.runReadyTimer()
    await settle()
    test.children[0]!.die(1, DUPLICATE)

    expect(test.deleted).toEqual([])
    expect(test.supervisor.states()[0]?.detail).toContain('already has a forwarder hook')
  })

  it('drops an id that arrives after its child is gone', async () => {
    const test = harness(undefined, { gatedRead: true })
    test.supervisor.reconcile(new Map([['nplez1/orca', 1]]))
    test.children[0]!.ready()
    // The read is still in flight when the child dies; another computer could own the hook by now.
    test.children[0]!.die(1, DUPLICATE)
    test.releaseRead(41)
    await settle()
    test.runLastTimer()
    await settle()
    test.children.at(-1)!.die(1, DUPLICATE)

    expect(test.deleted).toEqual([])
  })

  it('clears again when a new child made a new hook, without waiting to look stable', async () => {
    const test = harness(undefined, { hookIds: [41, 42] })
    test.supervisor.reconcile(new Map([['nplez1/orca', 1]]))
    test.children[0]!.ready()
    await settle()
    test.children[0]!.die(1, DUPLICATE)
    test.runLastTimer()
    await settle()
    // Under the stable window, so the ladder has not reset: the new id is what lets the clear run.
    test.children.at(-1)!.ready()
    await settle()
    test.children.at(-1)!.die(1, DUPLICATE)

    expect(test.deleted).toEqual([
      { repo: 'nplez1/orca', id: 41 },
      { repo: 'nplez1/orca', id: 42 }
    ])
  })

  it('may delete again after a run that stayed up, so one failed delete is not permanent', async () => {
    const test = harness(undefined, { hookIds: [41, 42] })
    test.supervisor.reconcile(new Map([['nplez1/orca', 1]]))
    test.children[0]!.ready()
    await settle()
    test.children[0]!.die(1, DUPLICATE)
    test.runLastTimer()
    await settle()
    test.children.at(-1)!.ready()
    await settle()
    test.advance(GH_FORWARD_STABLE_MS)
    test.children.at(-1)!.die(1, DUPLICATE)

    expect(test.deleted).toEqual([
      { repo: 'nplez1/orca', id: 41 },
      { repo: 'nplez1/orca', id: 42 }
    ])
  })

  it('clears the hook a switch-off left behind, because its id outlives the entry', async () => {
    const test = harness(undefined, { hookIds: [41] })
    test.supervisor.reconcile(new Map([['nplez1/orca', 1]]))
    test.children[0]!.ready()
    await settle()

    // Switched off: the child is killed, its entry goes, and the hook that kill left behind is still
    // this host's. Switched back on in the same session, the respawn dies on that very hook.
    test.supervisor.reconcile(new Map())
    expect(test.children[0]!.killed).toBe(1)
    test.supervisor.reconcile(new Map([['nplez1/orca', 1]]))
    expect(test.children).toHaveLength(2)
    test.children[1]!.die(1, DUPLICATE)

    // The fresh entry holds no id of its own, so the id has to have outlived it: the one id this host
    // may delete, and the whole reason the owner is not asked to do it by hand.
    expect(test.deleted).toEqual([{ repo: 'nplez1/orca', id: 41 }])
    test.runLastTimer()
    await settle()
    expect(test.children).toHaveLength(3)
  })

  it('treats a spawn that never happened as a death, not as a running forwarder', () => {
    const test = harness()
    test.supervisor.reconcile(new Map([['nplez1/orca', 1]]))
    test.children[0]!.fail('spawn gh ENOENT')

    expect(test.supervisor.states()[0]).toMatchObject({
      status: 'restarting',
      detail: 'spawn gh ENOENT'
    })
    expect(test.restartTimer()).toHaveLength(1)
    expect(test.runLastTimer()).toBe(GH_FORWARD_BACKOFF_MS[0])
    expect(test.children).toHaveLength(2)
  })

  it('is taken as up when it says nothing, and says so once the ladder is exhausted', () => {
    const test = harness()
    test.supervisor.reconcile(new Map([['nplez1/orca', 1]]))
    // A child that prints no readiness line is still up: the line is gh's to change, not ours.
    test.runLastTimer()
    expect(test.supervisor.states()[0]).toMatchObject({ status: 'running' })

    for (let death = 0; death <= GH_FORWARD_BACKOFF_MS.length; death += 1) {
      test.children.at(-1)!.die(1, 'HTTP 403: Resource not accessible by integration\n')
      if (death < GH_FORWARD_BACKOFF_MS.length) {
        test.runLastTimer()
      }
    }
    // Past the ladder it still retries at the cap, but stops pretending to be merely unlucky.
    expect(test.supervisor.states()[0]).toMatchObject({ status: 'failed' })
    expect(test.runLastTimer()).toBe(GH_FORWARD_BACKOFF_MS.at(-1))
  })

  it('waits, rather than forwarding into nothing, while the ingress has no URL', () => {
    const test = harness(null)
    test.supervisor.reconcile(new Map([['nplez1/orca', 1]]))
    expect(test.children).toHaveLength(0)
    expect(test.supervisor.states()[0]).toMatchObject({ status: 'waiting' })

    // The listener took its port: the next reconcile starts the forwarder.
    test.setUrl('http://127.0.0.1:43000/hook/wh_ingress00000000/token')
    test.supervisor.reconcile(new Map([['nplez1/orca', 1]]))
    expect(test.children).toHaveLength(1)
    test.children[0]!.ready()
    expect(test.supervisor.states()[0]).toMatchObject({ status: 'running' })
  })
})

describe('a forwarder two bots share', () => {
  it('survives while a second subscriber exists, and stops when the last one leaves', () => {
    const test = harness()
    test.supervisor.reconcile(new Map([['nplez1/orca', 1]]))
    expect(test.children).toHaveLength(1)

    // A second bot switches on for the same repo: one process still, and nobody restarted it.
    test.supervisor.reconcile(new Map([['nplez1/orca', 2]]))
    expect(test.children).toHaveLength(1)
    expect(test.children[0]!.killed).toBe(0)
    expect(test.supervisor.states()[0]).toMatchObject({ subscribers: 2 })

    // The first one switches off: the forwarder is still the second bot's.
    test.supervisor.reconcile(new Map([['nplez1/orca', 1]]))
    expect(test.children).toHaveLength(1)
    expect(test.children[0]!.killed).toBe(0)

    // The last one switches off: it stops, and nothing restarts it.
    test.supervisor.reconcile(new Map())
    expect(test.children[0]!.killed).toBe(1)
    expect(test.supervisor.states()).toEqual([])
    expect(test.restartTimer()).toEqual([])
  })

  it('shares one child between two spellings of the same repository', () => {
    const test = harness()
    test.supervisor.reconcile(
      new Map([
        ['StablyAI/orca', 1],
        ['stablyai/orca', 1]
      ])
    )
    expect(test.children).toHaveLength(1)
    // The owner's own capitalisation, and both subscribers counted under it.
    expect(test.supervisor.states()).toMatchObject([{ repo: 'StablyAI/orca', subscribers: 2 }])
  })

  it('cancels a pending restart when its last subscriber leaves meanwhile', () => {
    const test = harness()
    test.supervisor.reconcile(new Map([['nplez1/orca', 1]]))
    test.children[0]!.die(1)
    expect(test.restartTimer()).toHaveLength(1)

    test.supervisor.reconcile(new Map())
    expect(test.restartTimer()).toEqual([])
    // Even if a timer did fire, the entry it belonged to is gone.
    expect(test.children).toHaveLength(1)
  })
})

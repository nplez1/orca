import { describe, expect, it } from 'vitest'
import {
  GH_FORWARD_BACKOFF_MS,
  GH_FORWARD_STABLE_MS,
  GhForwarderSupervisor,
  type GhForwarderChild
} from './gh-forwarder-supervisor'

type FakeChild = GhForwarderChild & {
  repo: string
  killed: number
  die: (code?: number | null, stderr?: string | null) => void
}

/** A harness: every child it hands out is controllable, and every timer waits for the test. */
function harness(url: string | null = 'http://127.0.0.1:43000/hook/wh_ingress00000000/token') {
  let now = 1_000_000
  const children: FakeChild[] = []
  const timers: { delayMs: number; run: () => void; cancelled: boolean }[] = []
  let ingress = url
  const supervisor = new GhForwarderSupervisor({
    spawn: (repo) => {
      const child: FakeChild = {
        repo,
        killed: 0,
        die: (code = 0, stderr = null) => {
          for (const listener of exits) {
            listener({ code, stderr })
          }
        },
        onExit: (listener) => {
          exits.push(listener)
        },
        kill: () => {
          child.killed += 1
        }
      }
      const exits: ((detail: { code: number | null; stderr: string | null }) => void)[] = []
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
  return {
    supervisor,
    children,
    timers,
    /** Time passing for the supervisor's own clock, not for a timer. */
    advance: (ms: number) => {
      now += ms
    },
    lastTimer: () => timers.findLast((timer) => !timer.cancelled) ?? null,
    runLastTimer: () => {
      const timer = timers.findLast((entry) => !entry.cancelled)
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

describe('a gh webhook forwarder that dies', () => {
  it('is restarted, with a backoff that grows and starts over once it has stayed up', () => {
    const test = harness()
    test.supervisor.reconcile(new Map([['nplez1/orca', 1]]))
    expect(test.children).toHaveLength(1)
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
    }
    expect(delays).toEqual(GH_FORWARD_BACKOFF_MS.slice(0, 3))
    expect(test.children).toHaveLength(4)
    expect(test.supervisor.states()[0]).toMatchObject({ status: 'running', restarts: 3 })

    // One that ran for a while before dying resets the ladder: a rare drop is not a broken switch.
    test.advance(GH_FORWARD_STABLE_MS)
    test.children.at(-1)!.die(1)
    expect(test.runLastTimer()).toBe(GH_FORWARD_BACKOFF_MS[0])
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
    expect(test.supervisor.states()[0]).toMatchObject({ subscribers: 2, status: 'running' })

    // The first one switches off: the forwarder is still the second bot's.
    test.supervisor.reconcile(new Map([['nplez1/orca', 1]]))
    expect(test.children).toHaveLength(1)
    expect(test.children[0]!.killed).toBe(0)

    // The last one switches off: it stops, and nothing restarts it.
    test.supervisor.reconcile(new Map())
    expect(test.children[0]!.killed).toBe(1)
    expect(test.supervisor.states()).toEqual([])
    expect(test.lastTimer()).toBeNull()
  })

  it('cancels a pending restart when its last subscriber leaves meanwhile', () => {
    const test = harness()
    test.supervisor.reconcile(new Map([['nplez1/orca', 1]]))
    test.children[0]!.die(1)
    expect(test.timers).toHaveLength(1)

    test.supervisor.reconcile(new Map())
    expect(test.timers[0]!.cancelled).toBe(true)
    // Even if the timer did fire, the entry it belonged to is gone.
    test.timers[0]!.run()
    expect(test.children).toHaveLength(1)
  })
})

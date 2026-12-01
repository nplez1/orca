import { describe, expect, it } from 'vitest'
import { isForkOwnedPath } from '../../local/fork-owned-paths.mjs'
import {
  ACCEPTED_RUNNER_LABELS,
  ALLOWED_INERT,
  EXPECTED_TRIGGERS,
  FORK_SCHEDULES,
  REQUIRED,
  actionsPermissionsArgs,
  calleesOf,
  judgeActionsEnabled,
  judgeEnablement,
  readFacts,
  residualProblems,
  runnerLabelsOf,
  triggersOf
} from '../../local/check-actions-enablement.mjs'

const active = (path, id = 1) => ({ id, path, state: 'active', name: path.split('/').pop() })
const disabled = (path, id = 2) => ({ id, path, state: 'disabled_manually', name: path })
const factsFor = (path, triggers, extra = {}) => ({
  [path]: { triggers, runnerLabels: [], ...extra }
})

const judge = (workflows, facts, options) => judgeEnablement({ workflows, facts }, options)

describe('the pinned trigger table', () => {
  it('pins exactly the enabled set, with no path in one list and not the other', () => {
    expect([...REQUIRED, ...ALLOWED_INERT].sort()).toEqual(Object.keys(EXPECTED_TRIGGERS).sort())
  })

  it('matches the files in this checkout, so drift is named the same day, not at the next release', () => {
    const facts = readFacts(Object.keys(EXPECTED_TRIGGERS))

    for (const [path, pinned] of Object.entries(EXPECTED_TRIGGERS)) {
      expect(facts[path].triggers.sort(), path).toEqual([...pinned].sort())
    }
  })

  it('reads the three YAML shapes GitHub accepts, including the boolean reading of `on:`', () => {
    expect(triggersOf('on: push\n')).toEqual(['push'])
    expect(triggersOf('on: [push, pull_request]\n')).toEqual(['push', 'pull_request'])
    expect(triggersOf('on:\n  push:\n    branches: [main]\n')).toEqual(['push'])
  })
})

describe('inherited crons', () => {
  // The 2026-11-06 disable: `node-server-tests.yml` and `performance-contracts.yml` carried upstream's
  // cron, nobody on this fork wrote it, and `EXPECTED_TRIGGERS` pinned it as expected — so the check
  // that exists to catch work nobody asked for was instead enforcing it.
  it('reports an enabled lane on a clock this fork never asked for', () => {
    const path = '.github/workflows/node-server-tests.yml'
    const verdict = judge([active(path)], factsFor(path, ['pull_request', 'schedule']), {
      required: [path],
      allowedInert: [],
      expected: { [path]: ['pull_request', 'schedule'] },
      forkSchedules: FORK_SCHEDULES
    })

    expect(verdict.inheritedSchedules).toEqual([{ path, id: 1 }])
    expect(verdict.ok).toBe(false)
  })

  it('is not auto-disabled, because the fix is to delete the cron and keep the lane', () => {
    const path = '.github/workflows/node-server-tests.yml'
    const verdict = judge([active(path)], factsFor(path, ['pull_request', 'schedule']), {
      required: [],
      allowedInert: [path],
      expected: { [path]: ['pull_request', 'schedule'] },
      forkSchedules: FORK_SCHEDULES
    })

    expect(verdict.disableTargets).toEqual([])
    expect(residualProblems({ verdict })).toBe(1)
  })

  it('accepts a cron the fork wrote for itself', () => {
    const path = '.github/workflows/fork-main-tests.yml'
    const verdict = judge([active(path)], factsFor(path, ['schedule', 'workflow_dispatch']), {
      required: [path],
      allowedInert: [],
      expected: { [path]: ['schedule', 'workflow_dispatch'] },
      forkSchedules: FORK_SCHEDULES
    })

    expect(verdict.inheritedSchedules).toEqual([])
    expect(verdict.ok).toBe(true)
  })

  it('names a reason for every file it allows a clock, and every one is a lane this fork owns', () => {
    for (const [path, why] of Object.entries(FORK_SCHEDULES)) {
      expect(REQUIRED, path).toContain(path)
      expect(why.length, path).toBeGreaterThan(20)
    }
  })

  // The perf contracts are the one lane whose clock this fork owns but whose work is upstream's file, so
  // the cron reaches it through a call edge. A retargeted or dropped `uses:` leaves a scheduled lane that
  // runs green doing nothing, which every other check here reports as healthy.
  it('reaches the perf contracts through the fork lane that carries their clock', () => {
    const caller = '.github/workflows/fork-performance-contracts.yml'

    expect(readFacts([caller])[caller].callees).toEqual([
      '.github/workflows/performance-contracts.yml'
    ])
  })

  it('leaves no inherited cron enabled in this checkout', () => {
    const enabled = [...REQUIRED, ...ALLOWED_INERT]
    // Scoped to the enabled set: `readFacts` also resolves callees, and a disabled callee may carry a
    // cron of its own without that cron ever firing — `e2e.yml` does exactly that.
    const facts = readFacts(enabled)

    for (const path of enabled) {
      if ((facts[path]?.triggers ?? []).includes('schedule')) {
        expect(Object.hasOwn(FORK_SCHEDULES, path), `${path} fires on a cron`).toBe(true)
      }
    }
  })
})

describe('the repo-level Actions switch', () => {
  // On 2026-11-06 every per-workflow state read `active` and this check said OK while nothing had run
  // for 33 hours, because nothing here looked at the repository-level switch at all.
  it('reports an explicit false, which no per-workflow state would show', () => {
    expect(judgeActionsEnabled({ enabled: false, allowed_actions: 'all' })).toMatchObject({
      allowedActions: 'all'
    })
    expect(judgeActionsEnabled({ enabled: false }).reason).toContain('no lane here can run')
  })

  it('stays quiet when Actions are on, so a normal run gains no noise', () => {
    expect(judgeActionsEnabled({ enabled: true, allowed_actions: 'all' })).toBe(null)
  })

  it('stays quiet on an unreadable payload rather than reddening a permissions hiccup', () => {
    expect(judgeActionsEnabled(null)).toBe(null)
    expect(judgeActionsEnabled('nope')).toBe(null)
    expect(judgeActionsEnabled({})).toBe(null)
  })

  it('asks the endpoint that answers the question, not one that reports the same false green', () => {
    expect(actionsPermissionsArgs().join(' ')).toBe('api repos/nplez1/orca/actions/permissions')
  })
})

describe('a lane that grew a trigger', () => {
  it('reports a required lane but leaves it enabled, so the sweep cannot disarm the watchdog', () => {
    const path = '.github/workflows/fork-ci-health.yml'
    const verdict = judge([active(path)], factsFor(path, ['schedule', 'push']), {
      required: [path],
      allowedInert: [],
      expected: { [path]: ['schedule', 'workflow_dispatch'] }
    })

    expect(verdict.ok).toBe(false)
    expect(verdict.triggerDrift).toEqual([
      { path, expected: ['schedule', 'workflow_dispatch'], all: ['schedule', 'push'] }
    ])
    expect(verdict.requiredTriggerDrift.map((entry) => entry.path)).toEqual([path])
    expect(verdict.disableTargets).toEqual([])
    // And it stays outstanding under --fix, so the sweep cannot report itself clean.
    expect(residualProblems({ verdict, fix: true, disabled: [], failed: [] })).toBe(1)
  })

  it('disables a lane that is allowed to be inert, because disabled is fine for one', () => {
    const path = '.github/workflows/ci-cache-warmup-platform-jobs.yml'
    const verdict = judge([active(path)], factsFor(path, ['workflow_dispatch', 'pull_request']), {
      required: [],
      allowedInert: [path],
      expected: { [path]: ['workflow_dispatch'] }
    })

    expect(verdict.requiredTriggerDrift).toEqual([])
    expect(verdict.disableTargets.map((target) => target.path)).toEqual([path])
  })

  it('is clean when the triggers match regardless of the order they are written in', () => {
    const path = '.github/workflows/mobile.yml'
    const verdict = judge([active(path)], factsFor(path, ['push', 'pull_request']), {
      required: [path],
      allowedInert: [],
      expected: { [path]: ['pull_request', 'push'] }
    })

    expect(verdict.ok).toBe(true)
  })

  it('treats an enabled file with no pin as a problem, not as permission', () => {
    const path = '.github/workflows/unpinned.yml'
    const verdict = judge([active(path)], factsFor(path, ['pull_request']), {
      required: [],
      allowedInert: [path]
    })

    expect(verdict.unpinned).toEqual([{ path, all: ['pull_request'] }])
    expect(verdict.disableTargets.map((target) => target.why)).toEqual([
      'active with no pinned triggers'
    ])
  })

  // The sweep now runs unattended, so a required lane must not be reachable by any disable route —
  // which is what the old unfiltered `unpinned` mapping allowed.
  it('reports a required lane with no pin and never disables it', () => {
    const path = '.github/workflows/node-server-tests.yml'
    const verdict = judge([active(path)], factsFor(path, ['pull_request']), {
      required: [path],
      allowedInert: [],
      expected: {}
    })

    expect(verdict.needsDecision).toEqual([
      { path, why: 'active with no pinned triggers', kind: 'required', listed: true }
    ])
    expect(verdict.disableTargets).toEqual([])
    expect(verdict.ok).toBe(false)
    expect(residualProblems({ verdict, fix: true, disabled: [], failed: [] })).toBe(1)
  })
})

describe('what the sweep may turn off', () => {
  // A sync enables every workflow file it adds, and that is the class this exists to clear.
  it('disables an inherited file that is on neither list', () => {
    const path = '.github/workflows/orca-server-artifact.yml'
    const verdict = judge([active(path)], factsFor(path, ['pull_request']), {
      required: [],
      allowedInert: [],
      expected: {}
    })

    expect(verdict.needsDecision).toEqual([])
    expect(verdict.disableTargets.map((target) => target.path)).toEqual([path])
    expect(residualProblems({ verdict, fix: true, disabled: [path], failed: [] })).toBe(0)
  })

  // `.github/workflows/fork-*.yml` cannot have arrived from a sync, so an active one with no entry is a
  // person's decision: report it, let it open an issue nobody delegates, never revert it.
  it('reports a fork-owned lane with no entry instead of disabling it', () => {
    const path = '.github/workflows/fork-new-lane.yml'
    const verdict = judge([active(path)], factsFor(path, ['schedule', 'workflow_dispatch']), {
      required: [],
      allowedInert: [],
      expected: {}
    })

    expect(verdict.drift.map((entry) => entry.path)).toEqual([path])
    expect(verdict.needsDecision).toEqual([
      { path, why: "active but not on the fork's live list", kind: 'fork-owned', listed: false }
    ])
    expect(verdict.disableTargets).toEqual([])
    expect(verdict.ok).toBe(false)
    // And it stays outstanding under --fix, so a sweep cannot report itself clean having left it.
    expect(residualProblems({ verdict, fix: true, disabled: [], failed: [] })).toBe(1)
  })

  // The other two routes into `disableTargets` are guarded the same way; only the drift route fires
  // today, and a fork-owned lane someone parks in ALLOWED_INERT must not lose to a trigger edit.
  it('leaves a fork-owned lane alone when its triggers change shape', () => {
    const path = '.github/workflows/fork-new-lane.yml'
    const verdict = judge([active(path)], factsFor(path, ['workflow_dispatch', 'push']), {
      required: [],
      allowedInert: [path],
      expected: { [path]: ['workflow_dispatch'] }
    })

    expect(verdict.disableTargets).toEqual([])
    expect(verdict.needsDecision).toEqual([
      { path, why: 'its triggers changed shape', kind: 'fork-owned', listed: true }
    ])
  })

  // Six required lanes are fork-owned too, and `kind` names the guard that held the lane back: saying
  // "enabled with no entry" about `fork-main-tests.yml` would point the reader at a cause it does not
  // have, and a required lane stays delegable while a fork-owned one does not.
  it('names the required guard, not the fork-owned one, when a lane is both', () => {
    const path = '.github/workflows/fork-main-tests.yml'
    const verdict = judge([active(path)], factsFor(path, ['schedule', 'push']), {
      required: [path],
      allowedInert: [],
      expected: { [path]: ['schedule', 'workflow_dispatch'] }
    })

    expect(verdict.disableTargets).toEqual([])
    expect(verdict.needsDecision).toEqual([
      { path, why: 'its triggers changed shape', kind: 'required', listed: true }
    ])
    expect(residualProblems({ verdict, fix: true, disabled: [], failed: [] })).toBe(1)
  })
})

describe('the fork-owned reading', () => {
  // It has to agree with `forkOwnedPathspec` in the same module, or the sweep and the commit guard
  // disagree about which files a sync could have added.
  it('matches the list the same way git reads its pathspecs', () => {
    expect(isForkOwnedPath('.github/workflows/fork-ci-health.yml')).toBe(true)
    expect(isForkOwnedPath('.github/workflows/fork-new.yml')).toBe(true)
    // A `*` stays inside one segment, and the extension is part of the entry.
    expect(isForkOwnedPath('.github/workflows/nested/fork-new.yml')).toBe(false)
    expect(isForkOwnedPath('.github/workflows/fork-new.yaml')).toBe(false)
    // A directory entry is a prefix; the bare name is not the directory.
    expect(isForkOwnedPath('local/actions-enablement-contract.mjs')).toBe(true)
    expect(isForkOwnedPath('local')).toBe(false)
    expect(isForkOwnedPath('LOCAL-PATCHES.md')).toBe(true)
    // An inherited lane is the whole point: it is not fork-owned.
    expect(isForkOwnedPath('.github/workflows/orca-server-artifact.yml')).toBe(false)
  })
})

describe('triggers and runners that must never reach an active file', () => {
  it('rejects pull_request_target even when the rest of the shape is pinned', () => {
    const path = '.github/workflows/ci-closed-pr-caches.yml'
    const verdict = judge([active(path)], factsFor(path, ['pull_request_target']), {
      required: [path],
      allowedInert: [],
      expected: { [path]: ['pull_request_target'] }
    })

    expect(verdict.forbiddenTriggers).toEqual([{ path, triggers: ['pull_request_target'] }])
    expect(verdict.ok).toBe(false)
  })

  it('rejects workflow_run too, which also runs with a write token on fork events', () => {
    const path = '.github/workflows/some-followup.yml'
    const verdict = judge([active(path)], factsFor(path, ['workflow_run']), {
      required: [path],
      allowedInert: [],
      expected: { [path]: ['workflow_run'] }
    })

    expect(verdict.forbiddenTriggers).toEqual([{ path, triggers: ['workflow_run'] }])
  })

  it('rejects a blacksmith label on a file that is not recorded as accepting one', () => {
    const path = '.github/workflows/unit-module-cache.yml'
    const verdict = judge(
      [active(path)],
      { [path]: { triggers: ['workflow_call'], runnerLabels: ['blacksmith-4vcpu-ubuntu-2404'] } },
      { required: [path], allowedInert: [], expected: { [path]: ['workflow_call'] } }
    )

    expect(verdict.unapprovedRunners).toEqual([
      { path, labels: ['blacksmith-4vcpu-ubuntu-2404'], reachedFrom: path }
    ])
  })

  it('fails a new label in an excepted file, so the exception cannot cover a job added later', () => {
    // The table is empty in this tree, so the rule is pinned against a table of this test's own: an
    // exception covers the labels it lists and nothing a later job adds.
    const path = '.github/workflows/unit-tests.yml'
    const accepted = ['blacksmith-4vcpu-ubuntu-2404']
    const verdict = judge(
      [active(path)],
      {
        [path]: {
          triggers: EXPECTED_TRIGGERS[path],
          runnerLabels: [...accepted, 'blacksmith-16vcpu-ubuntu-2404']
        }
      },
      {
        required: [path],
        allowedInert: [],
        expected: { [path]: EXPECTED_TRIGGERS[path] },
        acceptedRunners: { [path]: { labels: accepted, reason: 'pinned by this test' } }
      }
    )

    expect(verdict.unapprovedRunners).toEqual([
      { path, labels: ['blacksmith-16vcpu-ubuntu-2404'], reachedFrom: path }
    ])
  })

  it('reports a label a callee would request, naming the active lane that reaches it', () => {
    const caller = '.github/workflows/fork-release.yml'
    const callee = '.github/workflows/some-callee.yml'
    const verdict = judge(
      [active(caller)],
      {
        [caller]: { triggers: EXPECTED_TRIGGERS[caller], runnerLabels: [], callees: [callee] },
        [callee]: { triggers: ['workflow_call'], runnerLabels: ['blacksmith-8vcpu-ubuntu-2404'] }
      },
      { required: [caller], allowedInert: [], expected: { [caller]: EXPECTED_TRIGGERS[caller] } }
    )

    expect(verdict.unapprovedRunners).toEqual([
      { path: callee, labels: ['blacksmith-8vcpu-ubuntu-2404'], reachedFrom: caller }
    ])
  })

  it('rejects a self-hosted runner, which on a public fork is a path from a fork PR to a machine', () => {
    const text = `on: workflow_call
jobs:
  a:
    runs-on: [self-hosted, linux]
`

    expect(runnerLabelsOf(text)).toEqual(['self-hosted'])
  })

  it('rejects a larger-runner suffix, which bills even on a public repository', () => {
    const text = `on: workflow_call
jobs:
  a:
    runs-on: macos-15-xlarge
`

    expect(runnerLabelsOf(text)).toEqual(['macos-15-xlarge'])
  })

  it('catches the larger-runner spellings GitHub uses for Linux and Windows', () => {
    const text = `on: workflow_call
jobs:
  a:
    runs-on: windows-latest-8-cores
  b:
    runs-on: ubuntu-22.04-16core
`

    expect(runnerLabelsOf(text)).toEqual(['ubuntu-22.04-16core', 'windows-latest-8-cores'])
  })

  it('matches a label family whatever its case, as GitHub does', () => {
    expect(runnerLabelsOf('jobs:\n  a:\n    runs-on: Self-Hosted\n')).toEqual(['Self-Hosted'])
  })

  it('does not read prose as a label request', () => {
    const text = `concurrency:
  group: deploy-self-hosted-now
jobs:
  a:
    runs-on: ubuntu-latest
    steps:
      - run: echo depot-ubuntu
`

    expect(runnerLabelsOf(text)).toEqual([])
  })

  it('ignores a label that sits under env: or script:, neither of which can select a runner', () => {
    const text = `on: workflow_call
jobs:
  a:
    runs-on: ubuntu-latest
    env:
      NOTE: blacksmith-8vcpu-ubuntu-2404
    steps:
      - uses: actions/github-script@v7
        with:
          script: |
            const ok = process.env.RUNNER_NAME?.startsWith('blacksmith-')
`

    expect(runnerLabelsOf(text)).toEqual([])
  })

  it('takes call edges from parsed jobs, so a path in a comment or a run: string is not one', () => {
    const text = `on: workflow_call
jobs:
  real:
    uses: ./.github/workflows/unit-tests.yml
  note:
    runs-on: ubuntu-latest
    steps:
      - run: echo "see ./.github/workflows/e2e.yml"
`

    expect(calleesOf(text)).toEqual(['.github/workflows/unit-tests.yml'])
  })

  it('ignores a label that is only compared or echoed, which is how unit-tests.yml mentions one', () => {
    const text = `on: workflow_call
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - run: echo "== blacksmith-8vcpu-ubuntu-2404"
`

    expect(runnerLabelsOf(text)).toEqual([])
  })

  it('finds a label in an input default, which is the one unit-tests.yml really asks for', () => {
    const text = `on:
  workflow_call:
    inputs:
      runner:
        default: blacksmith-4vcpu-ubuntu-2404
jobs:
  test:
    runs-on: \${{ inputs.runner }}
`

    expect(runnerLabelsOf(text)).toEqual(['blacksmith-4vcpu-ubuntu-2404'])
  })

  it('finds a label in a matrix list, which selects runners without the key `runs-on`', () => {
    const text = `on: workflow_call
jobs:
  warm:
    strategy:
      matrix:
        runner: [blacksmith-4vcpu-ubuntu-2404, ubuntu-24.04]
    runs-on: \${{ matrix.runner }}
`

    expect(runnerLabelsOf(text)).toEqual(['blacksmith-4vcpu-ubuntu-2404'])
  })

  it('finds a label a caller passes through with:, which is how the 2026-10-28 wedge happened', () => {
    const text = `on: workflow_call
jobs:
  unit:
    uses: ./.github/workflows/unit-tests.yml
    with:
      runner: blacksmith-8vcpu-ubuntu-2404
`

    expect(runnerLabelsOf(text)).toEqual(['blacksmith-8vcpu-ubuntu-2404'])
  })

  it('follows a call chain more than one hop, so a label two calls down is still judged', () => {
    const first = '.github/workflows/fork-main-tests.yml'
    const second = '.github/workflows/some-hub.yml'
    const third = '.github/workflows/some-callee.yml'
    const verdict = judge(
      [active(first)],
      {
        [first]: { triggers: EXPECTED_TRIGGERS[first], runnerLabels: [], callees: [second] },
        [second]: { triggers: ['workflow_call'], runnerLabels: [], callees: [third] },
        [third]: { triggers: ['workflow_call'], runnerLabels: ['blacksmith-8vcpu-ubuntu-2404'] }
      },
      { required: [first], allowedInert: [], expected: { [first]: EXPECTED_TRIGGERS[first] } }
    )

    expect(verdict.unapprovedRunners).toEqual([
      { path: third, labels: ['blacksmith-8vcpu-ubuntu-2404'], reachedFrom: first }
    ])
  })

  it('reports a callee it cannot read, rather than treating it as label-free', () => {
    const caller = '.github/workflows/fork-release.yml'
    const callee = '.github/workflows/some-gone.yml'
    const verdict = judge(
      [active(caller)],
      {
        [caller]: { triggers: EXPECTED_TRIGGERS[caller], runnerLabels: [], callees: [callee] },
        [callee]: { error: 'not in this checkout' }
      },
      { required: [caller], allowedInert: [], expected: { [caller]: EXPECTED_TRIGGERS[caller] } }
    )

    expect(verdict.unreadable).toEqual([
      { path: callee, reason: `reached from ${caller}: not in this checkout` }
    ])
    expect(verdict.ok).toBe(false)
  })

  it('finds a label inside a runs-on expression, not only a literal one', () => {
    const text = `on: pull_request
jobs:
  test:
    runs-on: \${{ inputs.fast && 'blacksmith-8vcpu-ubuntu-2404' || 'ubuntu-latest' }}
`

    expect(runnerLabelsOf(text)).toEqual(['blacksmith-8vcpu-ubuntu-2404'])
  })

  it('covers the tree in both directions, so neither the table nor the scan can drift', () => {
    const facts = readFacts(Object.keys(EXPECTED_TRIGGERS))

    for (const [path, entry] of Object.entries(facts)) {
      const accepted = ACCEPTED_RUNNER_LABELS[path]?.labels ?? []
      for (const label of entry.runnerLabels ?? []) {
        expect(accepted, `${path} names ${label}`).toContain(label)
      }
    }
    // The other way: a table entry whose file yields no labels is dead weight, which is exactly how a
    // key-restricted scan went blind to matrix lists without a test noticing.
    for (const [path, entry] of Object.entries(ACCEPTED_RUNNER_LABELS)) {
      const found = facts[path]?.runnerLabels ?? []
      for (const label of entry.labels) {
        expect(found, `${path} should name ${label}`).toContain(label)
      }
    }
  })
})

describe('the rest of the verdict', () => {
  it('reports an active file that is on neither list', () => {
    const verdict = judge([active('.github/workflows/mystery.yml')], factsFor('x', ['push']), {
      required: [],
      allowedInert: [],
      expected: {}
    })

    expect(verdict.drift.map((entry) => entry.path)).toEqual(['.github/workflows/mystery.yml'])
    expect(verdict.ok).toBe(false)
  })

  it('reports a required lane that is off, and a pinned file that is gone', () => {
    const off = '.github/workflows/fork-main-tests.yml'
    const gone = '.github/workflows/fork-release.yml'
    const verdict = judge(
      [disabled(off)],
      {},
      {
        required: [off],
        allowedInert: [],
        expected: { [off]: ['schedule', 'workflow_dispatch'], [gone]: ['workflow_dispatch'] }
      }
    )

    expect(verdict.missing).toEqual([{ path: off, state: 'disabled_manually' }])
    expect(verdict.stale).toEqual([
      { path: gone, reason: 'no workflow file by that path on the repository' }
    ])
  })

  it('does not read an unreadable file as inert', () => {
    const path = '.github/workflows/fork-release.yml'
    const verdict = judge(
      [active(path)],
      { [path]: { error: 'not in this checkout' } },
      {
        required: [path],
        allowedInert: []
      }
    )

    expect(verdict.unreadable).toEqual([{ path, reason: 'not in this checkout' }])
    expect(verdict.ok).toBe(false)
  })

  it('reports one problem per file, not one per check that it fails', () => {
    const path = '.github/workflows/mystery.yml'
    const verdict = judge([active(path)], factsFor(path, ['pull_request_target']), {
      required: [],
      allowedInert: [],
      expected: {}
    })

    expect(verdict.drift).toHaveLength(1)
    expect(verdict.forbiddenTriggers).toEqual([])
    expect(verdict.unpinned).toEqual([])
  })
})

describe('what --fix resolves and what it does not', () => {
  it('counts an unfixable finding as residual even after a clean --fix run', () => {
    const path = '.github/workflows/ci-closed-pr-caches.yml'
    const verdict = judge([active(path)], factsFor(path, ['pull_request_target']), {
      required: [path],
      allowedInert: [],
      expected: { [path]: ['pull_request_target'] }
    })

    expect(residualProblems({ verdict, fix: true, disabled: [], failed: [] })).toBe(1)
  })

  it('stops counting a disable target once it was disabled', () => {
    const path = '.github/workflows/mystery.yml'
    const verdict = judge([active(path)], factsFor(path, ['push']), {
      required: [],
      allowedInert: [],
      expected: {}
    })

    expect(residualProblems({ verdict, fix: true, disabled: [path], failed: [] })).toBe(0)
    expect(residualProblems({ verdict, fix: false, disabled: [], failed: [] })).toBe(1)
  })
})

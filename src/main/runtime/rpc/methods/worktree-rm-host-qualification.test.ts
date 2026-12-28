import '../dispatch/testing/unused-default-rpc-methods.test-fixture'
import { describe, expect, it, vi } from 'vitest'
import type { OrcaRuntimeService } from '../../orca-runtime'
import type { RpcRequest } from '../core'
import { RpcDispatcher } from '../dispatcher'
import { WORKTREE_METHODS } from './workspaces/worktree'
import { noClientBrowserPages } from '../testing/no-client-browser-pages.test-fixtures'

type RemovalTarget = { id: string; repoId: string; path: string; registered?: { hostId?: string } }

/**
 * Stands in for the runtime resolution `worktree.rm` now performs before removing: the target's
 * `registered` row is where the host of an unqualified removal comes from (#56664).
 */
function makeRuntime(
  repoHostIds: (string | undefined)[] = ['local'],
  targetHostId = 'local'
): OrcaRuntimeService {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the dispatcher only reaches the four worktree.rm members this double supplies.
  return {
    getRuntimeId: () => 'test-runtime',
    parts: {
      browser: noClientBrowserPages,
      catalog: {
        listRepos: () =>
          repoHostIds.map((executionHostId) => ({ id: 'repo-1', path: '/repo', executionHostId }))
      },
      queries: { listTerminals: vi.fn().mockResolvedValue([]) },
      workspaces: {
        workspaceLifecycle: null,
        ownsRecipeWorkspaceRemoval: () => false,
        resolveWorktreeRemovalTarget: vi.fn(
          async (selector: string, requiredHostId?: string): Promise<RemovalTarget> => ({
            id: selector.startsWith('id:') ? selector.slice(3) : selector,
            repoId: 'repo-1',
            path: '/repo/wt',
            registered: { hostId: requiredHostId ?? targetHostId }
          })
        ),
        removeManagedWorktree: vi.fn().mockResolvedValue({})
      },
      workspaceRemoval: { nestedWorktreeRemoval: { remove: vi.fn().mockResolvedValue({}) } }
    }
  } as unknown as OrcaRuntimeService
}

const WORKTREE_ID = 'repo-1::/repo/wt'

function makeRequest(params: unknown): RpcRequest {
  return { id: 'req-1', authToken: 'tok', method: 'worktree.rm', params }
}

/** The same slot the double's resolution names; only the id and the host vary by case. */
const target = (id: string, hostId?: string): RemovalTarget => ({
  id,
  repoId: 'repo-1',
  path: '/repo/wt',
  ...(hostId ? { registered: { hostId } } : {})
})

/** The removal options every case forwards; only the resolved checkout and host differ. */
const forwarded = (hostId?: string, resolved: RemovalTarget = target('wt-1', 'local')) => ({
  force: true,
  runHooks: false,
  allowUnverifiedPtyStop: false,
  allowFailedArchiveHook: false,
  requireMissingCheckout: false,
  // Why (fork): local(worktrees) forwards these alongside the other removal options.
  deleteRemoteBranch: false,
  waitForBackgroundRemoval: false,
  // Why: the checkout was resolved above, so removal is pinned to it instead of resolving again.
  resolvedTarget: resolved,
  ...(hostId ? { hostId } : {})
})

describe('worktree.rm host qualification', () => {
  it('routes an explicitly qualified removal to that host', async () => {
    const runtime = makeRuntime()
    const dispatcher = new RpcDispatcher({ runtime, methods: WORKTREE_METHODS })

    const response = await dispatcher.dispatch(
      makeRequest({ worktree: 'id:wt-1', hostId: 'local', force: true, runHooks: false })
    )

    expect(runtime.parts.workspaces.removeManagedWorktree).toHaveBeenCalledWith(
      'id:wt-1',
      forwarded('local')
    )
    expect(response).toMatchObject({ ok: true, result: { removed: true } })
  })

  it("resolves a paired client's own name for this host to our spelling", async () => {
    const runtime = makeRuntime(['local'])
    const dispatcher = new RpcDispatcher({ runtime, methods: WORKTREE_METHODS })

    const response = await dispatcher.dispatch(
      makeRequest({
        worktree: `id:${WORKTREE_ID}`,
        hostId: 'runtime:env-1',
        force: true,
        runHooks: false
      })
    )

    expect(runtime.parts.workspaces.resolveWorktreeRemovalTarget).toHaveBeenCalledWith(
      `id:${WORKTREE_ID}`,
      'local'
    )
    expect(runtime.parts.workspaces.removeManagedWorktree).toHaveBeenCalledWith(
      `id:${WORKTREE_ID}`,
      forwarded('local', target(WORKTREE_ID, 'local'))
    )
    expect(response).toMatchObject({ ok: true, result: { removed: true } })
  })

  it('keeps a client-minted stamp this store still uses for its own repo', async () => {
    const runtime = makeRuntime(['runtime:env-1'])
    const dispatcher = new RpcDispatcher({ runtime, methods: WORKTREE_METHODS })

    await dispatcher.dispatch(
      makeRequest({
        worktree: `id:${WORKTREE_ID}`,
        hostId: 'runtime:env-1',
        force: true,
        runHooks: false
      })
    )

    expect(runtime.parts.workspaces.removeManagedWorktree).toHaveBeenCalledWith(
      `id:${WORKTREE_ID}`,
      forwarded('runtime:env-1', target(WORKTREE_ID, 'runtime:env-1'))
    )
  })

  it('fails closed when the repo id carries both spellings', async () => {
    const runtime = makeRuntime(['local', 'runtime:env-1'])
    const dispatcher = new RpcDispatcher({ runtime, methods: WORKTREE_METHODS })

    const response = await dispatcher.dispatch(
      makeRequest({
        worktree: `id:${WORKTREE_ID}`,
        hostId: 'runtime:env-1',
        force: true,
        runHooks: false
      })
    )

    expect(response).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining('ambiguous across hosts') }
    })
    expect(runtime.parts.workspaces.removeManagedWorktree).not.toHaveBeenCalled()
  })

  it('leaves an ssh qualifier alone, since we do proxy those onward', async () => {
    const runtime = makeRuntime(['ssh:target-a'])
    const dispatcher = new RpcDispatcher({ runtime, methods: WORKTREE_METHODS })

    await dispatcher.dispatch(
      makeRequest({
        worktree: `id:${WORKTREE_ID}`,
        hostId: 'ssh:target-a',
        force: true,
        runHooks: false
      })
    )

    expect(runtime.parts.workspaces.removeManagedWorktree).toHaveBeenCalledWith(
      `id:${WORKTREE_ID}`,
      forwarded('ssh:target-a', target(WORKTREE_ID, 'ssh:target-a'))
    )
  })

  it.each([['bogus'], ['ssh:'], ['runtime:'], [''], [null], [42]])(
    'fails closed when an explicit host id is malformed: %j',
    async (hostId) => {
      const runtime = makeRuntime()
      const dispatcher = new RpcDispatcher({ runtime, methods: WORKTREE_METHODS })

      const response = await dispatcher.dispatch(
        makeRequest({ worktree: 'id:wt-1', hostId, force: true, runHooks: false })
      )

      expect(response).toMatchObject({ ok: false })
      expect(runtime.parts.workspaces.resolveWorktreeRemovalTarget).not.toHaveBeenCalled()
      expect(runtime.parts.workspaces.removeManagedWorktree).not.toHaveBeenCalled()
    }
  )

  // Why: an older client omits hostId. The runtime's own resolution decides which host owns the
  // selector — and it refuses a selector two hosts share — so removal must be handed that one
  // resolved checkout rather than resolving the selector again on the way through.
  it('resolves an old-client removal through the ambiguity-aware runtime lookup', async () => {
    const runtime = makeRuntime()
    const dispatcher = new RpcDispatcher({ runtime, methods: WORKTREE_METHODS })

    const response = await dispatcher.dispatch(
      makeRequest({ worktree: 'id:wt-1', force: true, runHooks: false })
    )

    expect(runtime.parts.workspaces.resolveWorktreeRemovalTarget).toHaveBeenCalledWith(
      'id:wt-1',
      undefined
    )
    expect(runtime.parts.workspaces.removeManagedWorktree).toHaveBeenCalledWith(
      'id:wt-1',
      forwarded('local')
    )
    expect(response).toMatchObject({ ok: true, result: { removed: true } })
  })

  it('fails closed when an old-client selector is ambiguous', async () => {
    const runtime = makeRuntime()
    vi.mocked(runtime.parts.workspaces.resolveWorktreeRemovalTarget).mockRejectedValue(
      new Error('selector_ambiguous')
    )
    const dispatcher = new RpcDispatcher({ runtime, methods: WORKTREE_METHODS })

    const response = await dispatcher.dispatch(
      makeRequest({ worktree: 'id:wt-1', force: true, runHooks: false })
    )

    expect(response).toMatchObject({ ok: false, error: { message: 'selector_ambiguous' } })
    expect(runtime.parts.workspaces.removeManagedWorktree).not.toHaveBeenCalled()
  })

  // Why: the resolved checkout is what pins removal, so an old-client target that names no host
  // still cannot be re-resolved onto another host's row on the way through.
  it('pins an old-client removal to the resolved checkout even without host evidence', async () => {
    const runtime = makeRuntime()
    const hostless = target('wt-1')
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the case is a resolved target with no host evidence, so it deliberately carries no registered row.
    vi.mocked(runtime.parts.workspaces.resolveWorktreeRemovalTarget).mockResolvedValue(
      hostless as never
    )
    const dispatcher = new RpcDispatcher({ runtime, methods: WORKTREE_METHODS })

    const response = await dispatcher.dispatch(
      makeRequest({ worktree: 'id:wt-1', force: true, runHooks: false })
    )

    expect(response).toMatchObject({ ok: true, result: { removed: true } })
    expect(runtime.parts.workspaces.removeManagedWorktree).toHaveBeenCalledWith(
      'id:wt-1',
      forwarded(undefined, hostless)
    )
  })

  // Why: a delete legitimately arrives after Git stops listing the path (the caller is clearing a
  // stale row). Pre-resolving the host must not turn that into a hard failure for a client that
  // sends no hostId — mobile could delete such a row before host qualification and must still be
  // able to. The runtime resolves a meta-backed target for it, and removal clears that row.
  it('still deletes a stale workspace for an old client once Git no longer lists it', async () => {
    const runtime = makeRuntime()
    const stale = target('wt-gone')
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: a stale row resolves from its metadata, so the target carries no registered checkout.
    vi.mocked(runtime.parts.workspaces.resolveWorktreeRemovalTarget).mockResolvedValue(
      stale as never
    )
    const dispatcher = new RpcDispatcher({ runtime, methods: WORKTREE_METHODS })

    const response = await dispatcher.dispatch(
      makeRequest({ worktree: 'id:wt-gone', force: true, runHooks: false })
    )

    expect(response).toMatchObject({ ok: true, result: { removed: true } })
    // Unqualified on purpose: the target already names the stale row, and removal still refuses
    // on its own if the id turns out to have two owners.
    expect(runtime.parts.workspaces.removeManagedWorktree).toHaveBeenCalledWith(
      'id:wt-gone',
      forwarded(undefined, stale)
    )
  })

  it('propagates a lookup failure instead of deleting unqualified', async () => {
    const runtime = makeRuntime()
    vi.mocked(runtime.parts.workspaces.resolveWorktreeRemovalTarget).mockRejectedValue(
      new Error('Project registration changed during worktree deletion. Retry deletion.')
    )
    const dispatcher = new RpcDispatcher({ runtime, methods: WORKTREE_METHODS })

    const response = await dispatcher.dispatch(
      makeRequest({ worktree: 'id:wt-1', force: true, runHooks: false })
    )

    expect(response).toMatchObject({ ok: false })
    expect(runtime.parts.workspaces.removeManagedWorktree).not.toHaveBeenCalled()
  })
})

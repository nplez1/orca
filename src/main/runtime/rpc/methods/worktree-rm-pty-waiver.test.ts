import '../dispatch/testing/unused-default-rpc-methods.test-fixture'
import { describe, expect, it, vi } from 'vitest'
import { RpcDispatcher } from '../dispatcher'
import type { RpcRequest } from '../core'
import type { OrcaRuntimeService } from '../../orca-runtime'
import { WORKTREE_METHODS } from './workspaces/worktree'
import { noClientBrowserPages } from '../testing/no-client-browser-pages.test-fixtures'

/** The checkout the runtime resolves before removing; its registered row is where the host comes from. */
const resolvedTarget = (hostId: string) => ({
  id: 'wt-1',
  repoId: 'repo-1',
  path: '/repo/wt-1',
  registered: { hostId }
})

function makeRuntime(hostId = 'local'): OrcaRuntimeService {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the dispatcher only reaches the three worktree.rm members this double supplies.
  return {
    getRuntimeId: () => 'test-runtime',
    parts: {
      browser: noClientBrowserPages,
      catalog: {
        listRepos: () => [{ id: 'repo-1', path: '/repo', executionHostId: 'local' }]
      },
      queries: { listTerminals: vi.fn().mockResolvedValue([]) },
      workspaces: {
        workspaceLifecycle: null,
        ownsRecipeWorkspaceRemoval: () => false,
        resolveWorktreeRemovalTarget: vi.fn().mockResolvedValue(resolvedTarget(hostId)),
        removeManagedWorktree: vi.fn().mockResolvedValue({})
      },
      workspaceRemoval: { nestedWorktreeRemoval: { remove: vi.fn().mockResolvedValue({}) } }
    }
  } as unknown as OrcaRuntimeService
}

/** The dispatcher validates against the Zod schema, so the test spells the wire shape. */
type RmParams = {
  hostId?: string
  force?: boolean
  runHooks?: boolean
  allowUnverifiedPtyStop?: boolean
  allowFailedArchiveHook?: boolean
}

async function dispatchRm(runtime: OrcaRuntimeService, params: RmParams): Promise<void> {
  const dispatcher = new RpcDispatcher({ runtime, methods: WORKTREE_METHODS })
  const request: RpcRequest = {
    id: 'req-1',
    authToken: 'tok',
    method: 'worktree.rm',
    params: { worktree: 'id:wt-1', ...params }
  }
  await dispatcher.dispatch(request)
}

/** Every waiver off unless a case turns it on — the defaults are the assertion. */
const forwarded = (
  hostId: string,
  overrides: Partial<Record<string, unknown>> = {}
): Record<string, unknown> => ({
  force: false,
  runHooks: false,
  allowUnverifiedPtyStop: false,
  allowFailedArchiveHook: false,
  requireMissingCheckout: false,
  // Why (fork): local(worktrees) forwards these alongside the other removal options.
  deleteRemoteBranch: false,
  waitForBackgroundRemoval: false,
  // Why: removal carries the checkout it was resolved against, so it never re-resolves to another host's row.
  resolvedTarget: resolvedTarget(hostId),
  hostId,
  ...overrides
})

// Why (#11960 and #19334): each waiver rides its own field. The desktop sets `force` for an
// ordinary confirmed delete, so keying either waiver off `force` would silently disable that gate
// on the primary delete path. These cases exist to keep `force` from acquiring a second meaning.
describe('worktree.rm waivers travel on their own fields', () => {
  it.each([
    [
      'an explicit PTY-stop waiver reaches the runtime',
      { hostId: 'local', force: true, allowUnverifiedPtyStop: true, runHooks: false },
      forwarded('local', { force: true, allowUnverifiedPtyStop: true })
    ],
    [
      'force alone does NOT waive the PTY-stop proof',
      { hostId: 'local', force: true, runHooks: false },
      forwarded('local', { force: true })
    ],
    [
      'an explicit archive-hook waiver reaches the runtime',
      { hostId: 'local', runHooks: true, allowFailedArchiveHook: true },
      forwarded('local', { runHooks: true, allowFailedArchiveHook: true })
    ],
    [
      'force plus a PTY waiver does NOT waive a failed archive hook',
      { hostId: 'local', force: true, allowUnverifiedPtyStop: true, runHooks: true },
      forwarded('local', { force: true, runHooks: true, allowUnverifiedPtyStop: true })
    ]
  ])('%s', async (_name, params, expected) => {
    const runtime = makeRuntime()
    await dispatchRm(runtime, params)
    expect(runtime.parts.workspaces.removeManagedWorktree).toHaveBeenCalledWith('id:wt-1', expected)
  })

  // Why: an older mobile client sends no hostId, so the host the removal runs on comes from the
  // checkout the runtime resolved — and the resolved target pins removal to that same checkout.
  it('resolves the checkout and forwards the host it resolved', async () => {
    const runtime = makeRuntime('ssh:builder')
    await dispatchRm(runtime, { force: true, runHooks: false })

    expect(runtime.parts.workspaces.resolveWorktreeRemovalTarget).toHaveBeenCalledWith(
      'id:wt-1',
      undefined
    )
    expect(runtime.parts.workspaces.removeManagedWorktree).toHaveBeenCalledWith(
      'id:wt-1',
      forwarded('ssh:builder', { force: true })
    )
  })
})

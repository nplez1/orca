import { describe, expect, it, vi } from 'vitest'
import type { RuntimeAccountController as Controller } from './runtime-account-controller'

const mocks = vi.hoisted(() => ({
  list: vi.fn((provider: string) => ({
    accounts: [{ id: `${provider}-account`, label: provider, integrations: [] }],
    activeAccountId: null
  }))
}))

vi.mock('../../../../shared/app-lifecycle/app-environment', () => ({
  hasAppEnvironment: () => true
}))

vi.mock('../../../managed-data-accounts/service', () => ({
  getManagedDataAccountService: () => ({ list: mocks.list, onChanged: () => () => {} })
}))

const { RuntimeAccountController } = await import('./runtime-account-controller')

const emptyClaudeState = {
  accounts: [],
  activeAccountId: null,
  activeAccountIdsByRuntime: { host: null, wsl: {} }
}

function servicesWithAccounts(
  onUsageListener?: (listener: (usage?: unknown) => void) => void
): Parameters<Controller['setServices']>[0] {
  const noRename = (): (() => void) => () => {}
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: only the members readRuntimeAccountsSnapshot and the change subscription touch are exercised here.
  return {
    claudeAccounts: {
      listAccounts: () => emptyClaudeState,
      listAccountsAsync: async () => emptyClaudeState,
      withSystemDefaultSignInStatus: async (state: typeof emptyClaudeState) => state,
      onAccountRenamed: noRename
    },
    codexAccounts: { listAccounts: async () => emptyClaudeState, onAccountRenamed: noRename },
    rateLimits: {
      getAccountRefreshGenerations: () => [],
      accountUsageDeltasEnabled: () => false,
      // Why this shape: the merged snapshot reads usage off the account stream, not `getState`.
      getStateForAccountStream: async () => ({ rateLimits: {}, usageRevision: 0 }),
      onStateChange: (listener: (usage?: unknown) => void) => {
        onUsageListener?.(listener)
        return () => {}
      }
    }
  } as unknown as Parameters<Controller['setServices']>[0]
}

describe('RuntimeAccountController data accounts', () => {
  it('lists only the provider the pane asked for', () => {
    const controller = new RuntimeAccountController()

    expect(controller.dataAccountsSnapshot('devin')).toEqual({ devin: expect.anything() })
    expect(mocks.list.mock.calls).toEqual([['devin']])
  })

  it('still lists every data-account provider when no provider is given', () => {
    mocks.list.mockClear()
    const controller = new RuntimeAccountController()

    const snapshot = controller.dataAccountsSnapshot()

    expect(Object.keys(snapshot).sort()).toEqual(['devin', 'muse', 'opencode'])
    expect(mocks.list.mock.calls).toEqual([['opencode'], ['devin'], ['muse']])
  })

  it('leaves both stores unread for a stream that shows no account-only provider', async () => {
    mocks.list.mockClear()
    const controller = new RuntimeAccountController()
    controller.setServices(servicesWithAccounts())

    const snapshot = await controller.getStreamSnapshot(false)

    expect(snapshot.snapshot).not.toHaveProperty('opencode')
    expect(snapshot.snapshot).not.toHaveProperty('devin')
    expect(mocks.list).not.toHaveBeenCalled()
  })

  it('keeps every data-account store in the stream every other watcher gets', async () => {
    mocks.list.mockClear()
    const controller = new RuntimeAccountController()
    controller.setServices(servicesWithAccounts())

    const snapshot = await controller.getStreamSnapshot()

    // Why the wrapper: the merged stream frame carries the snapshot beside its generations and
    // usage revision, so a client can tell a stale frame from a fresh one.
    expect(Object.keys(snapshot.snapshot).sort()).toEqual([
      'claude',
      'codex',
      'devin',
      'muse',
      'opencode',
      'rateLimits'
    ])
    expect(mocks.list).toHaveBeenCalledTimes(3)
  })

  it('leaves both stores unread on the pushes after a scoped stream opens', async () => {
    mocks.list.mockClear()
    const controller = new RuntimeAccountController()
    const usagePushes: ((usage?: unknown) => void)[] = []
    controller.setServices(servicesWithAccounts((listener) => usagePushes.push(listener)))
    const listener = vi.fn()
    controller.onChanged(listener, { includeDataAccounts: false })

    // A usage poll carries a state, which is the branch that used to read both stores.
    usagePushes[0]?.({})
    await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(1))

    // A rename or a data-account change republishes the whole roster through the stream.
    usagePushes[0]?.()
    await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(2))

    expect(mocks.list).not.toHaveBeenCalled()
    for (const [read] of listener.mock.calls) {
      expect(read.snapshot).not.toHaveProperty('opencode')
      expect(read.snapshot).not.toHaveProperty('devin')
    }
  })
})

import { describe, expect, it, vi } from 'vitest'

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
  getManagedDataAccountService: () => ({ list: mocks.list })
}))

const { RuntimeAccountController } = await import('./runtime-account-controller')

describe('RuntimeAccountController data accounts', () => {
  it('lists only the provider the pane asked for', () => {
    const controller = new RuntimeAccountController()

    expect(controller.dataAccountsSnapshot('devin')).toEqual({ devin: expect.anything() })
    expect(mocks.list.mock.calls).toEqual([['devin']])
  })

  it('still lists both providers when no provider is given', () => {
    mocks.list.mockClear()
    const controller = new RuntimeAccountController()

    const snapshot = controller.dataAccountsSnapshot()

    expect(Object.keys(snapshot).sort()).toEqual(['devin', 'opencode'])
    expect(mocks.list.mock.calls).toEqual([['opencode'], ['devin']])
  })
})

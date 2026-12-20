// @vitest-environment happy-dom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TooltipProvider } from '../../../ui/tooltip'
import { ProviderDirectory } from '../account-provider'
import { ManagedDataAccountsSection } from './ManagedDataAccountsSection'

const mocks = vi.hoisted(() => ({ callRuntimeRpc: vi.fn() }))

vi.mock('@/runtime/rpc/calls/runtime-rpc-call', () => ({
  callRuntimeRpc: mocks.callRuntimeRpc
}))

const emptyState = { accounts: [], activeAccountId: null }

function renderSection(provider: 'opencode' | 'devin'): void {
  render(
    <TooltipProvider>
      <ProviderDirectory
        value={{
          expanded: null,
          reveal: () => {},
          all: true,
          searchingSettings: false,
          controls: () => null,
          signIn: () => null,
          revealAddition: () => {}
        }}
      >
        <ManagedDataAccountsSection provider={provider} target={{ kind: 'local' }} />
      </ProviderDirectory>
    </TooltipProvider>
  )
}

describe('ManagedDataAccountsSection', () => {
  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
  })

  it('asks the host for its own provider only', async () => {
    // Why: the sibling OpenCode section is mounted whenever OpenCode is on, so an
    // unscoped read would list the store of a provider the user switched off.
    mocks.callRuntimeRpc.mockResolvedValue({ devin: emptyState })

    renderSection('devin')

    await waitFor(() => expect(mocks.callRuntimeRpc).toHaveBeenCalled())
    expect(mocks.callRuntimeRpc).toHaveBeenCalledWith(
      { kind: 'local' },
      'accounts.listData',
      { provider: 'devin' },
      expect.objectContaining({ signal: expect.anything() })
    )
  })

  it('reads its own provider back when the user refreshes', async () => {
    mocks.callRuntimeRpc.mockResolvedValue({ opencode: emptyState })

    renderSection('opencode')

    await waitFor(() => expect(mocks.callRuntimeRpc).toHaveBeenCalledTimes(1))
    const menuTrigger = screen.getByRole('button', { name: 'Add OpenCode account' })
    fireEvent.pointerDown(menuTrigger, { button: 0, ctrlKey: false })
    fireEvent.click(menuTrigger)
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Refresh accounts' }))

    await waitFor(() => expect(mocks.callRuntimeRpc).toHaveBeenCalledTimes(2))
    expect(mocks.callRuntimeRpc.mock.calls[1][2]).toEqual({ provider: 'opencode' })
  })
})

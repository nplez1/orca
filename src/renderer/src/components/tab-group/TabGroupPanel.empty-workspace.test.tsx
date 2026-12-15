// @vitest-environment happy-dom
import '@testing-library/jest-dom/vitest'
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import userEvent from '@testing-library/user-event'

const mocks = vi.hoisted(() => {
  const state = {
    activeWorktreeId: 'wt-a',
    rightSidebarOpen: false,
    sidebarOpen: true,
    groupsByWorktree: {},
    unifiedTabsByWorktree: {},
    tabsByWorktree: {},
    // Pointer and focus events on the pane call these store actions via getState().
    closeEmptyGroup: vi.fn(),
    focusGroup: vi.fn(),
    // Why a record: the panel shows its empty-tabs surface only for a workspace the user emptied,
    // not for one that has simply never been seeded.
    closedTerminalTabTombstonesByTabId: {
      'wt-a-emptied': {
        closedAt: 1_700_000_000_000,
        worktreeId: 'wt-a',
        reason: 'user',
        scope: 'workspace'
      }
    },
    repos: [],
    keybindings: {}
  }
  const useAppStore = Object.assign(
    (selector: (current: typeof state) => unknown): unknown => selector(state),
    { getInitialState: () => state, getState: () => state, subscribe: () => () => {} }
  )
  return { useAppStore, state, openNewTerminalTabInWorkspace: vi.fn() }
})

vi.mock('@/store', () => ({ useAppStore: mocks.useAppStore }))
vi.mock('../../store', () => ({ useAppStore: mocks.useAppStore }))
vi.mock('../tab-bar/TabBar', () => ({ default: () => null }))
vi.mock('../tab-bar/quick-commands/TabBarQuickCommandsButton', () => ({
  TabBarQuickCommandsButton: () => null
}))
vi.mock('@/runtime/browser/client-hosting/client-hosted-browser-row-state', () => ({
  useClientHostedBrowserRows: () => []
}))
vi.mock('@/components/tab-bar/use-tab-bar-default-agent', () => ({
  useTabBarDefaultAgent: () => ({ agent: null, isAgentLaunchPending: false })
}))
vi.mock('../../../../../resources/logo.svg', () => ({ default: 'logo.svg' }))
vi.mock('@/store/terminals/tabs/creation/terminal-active-workspace-creation', () => ({
  openNewTerminalTabInWorkspace: mocks.openNewTerminalTabInWorkspace
}))
vi.mock('./workspace-model/useTabGroupWorkspaceModel', () => ({
  useTabGroupWorkspaceModel: () => ({
    activeTab: null,
    agentSessionItems: [],
    browserItems: [],
    commands: {
      focusGroup: () => undefined,
      closeGroup: () => undefined
    },
    editorItems: [],
    tabBarOrder: [],
    terminalTabs: [],
    groupTabs: [],
    expandedPaneByTabId: {}
  })
}))

import { TooltipProvider } from '@/components/ui/tooltip'
import TabGroupPanel from './TabGroupPanel'

function panel(): React.JSX.Element {
  return (
    <TooltipProvider>
      <TabGroupPanel
        groupId="group-a"
        worktreeId="wt-a"
        isVisible
        isFocused
        hasSplitGroups={false}
        reserveClosedExplorerToggleSpace={false}
        reserveCollapsedSidebarHeaderSpace={false}
      />
    </TooltipProvider>
  )
}

beforeEach(() => {
  // The panel reads tombstones against the clock, so pin both: a stale stamp hides the surface.
  vi.useFakeTimers({ now: 1_700_000_000_000, shouldAdvanceTime: true })
  Object.assign(window, {
    api: {
      gh: {
        checkOrcaStarred: vi.fn().mockResolvedValue(true),
        starOrca: vi.fn().mockResolvedValue(true)
      },
      starNag: { complete: vi.fn().mockResolvedValue(undefined) },
      shell: { openUrl: vi.fn().mockResolvedValue(undefined) }
    }
  })
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  vi.useRealTimers()
})

describe('TabGroupPanel empty workspace surface', () => {
  it('shows the empty-tabs surface in place of the pane body', () => {
    render(panel())

    expect(screen.getByText('This workspace has no open tabs.')).toBeInTheDocument()
  })

  it('opens the first tab from the surface', async () => {
    render(panel())

    await userEvent.click(screen.getByRole('button', { name: 'New terminal' }))

    expect(mocks.openNewTerminalTabInWorkspace).toHaveBeenCalledTimes(1)
    expect(mocks.openNewTerminalTabInWorkspace).toHaveBeenCalledWith(
      expect.any(Function),
      'wt-a',
      'group-a'
    )
  })
})

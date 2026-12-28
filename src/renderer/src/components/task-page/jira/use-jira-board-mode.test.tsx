// @vitest-environment happy-dom

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useJiraBoardMode } from './use-jira-board-mode'

type BoardModeGroups = Parameters<typeof useJiraBoardMode>[0]

const STORAGE_KEY = 'orca.jira.board-view.v1'

type BoardModeTestState = {
  accountBackedTaskSourceHostId: string
  jiraBoardViewMode: 'board' | 'list'
  setJiraBoardViewMode: ReturnType<typeof vi.fn>
  jiraSelectedBoard: { boardId: string; siteId: string; name: string }
  jiraDetailSourceContext: null
  jiraTaskSourceContext: null
  selectedJiraIssue: null
}

function model(overrides: Partial<BoardModeTestState> = {}): BoardModeGroups {
  const state: BoardModeTestState = {
    selectedJiraIssue: null,
    jiraDetailSourceContext: null,
    jiraTaskSourceContext: null,
    accountBackedTaskSourceHostId: 'local',
    jiraBoardViewMode: 'board',
    setJiraBoardViewMode: vi.fn(),
    jiraSelectedBoard: { boardId: '42', siteId: 'site-1', name: 'Payments' },
    ...overrides
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: This harness supplies every field the board mode reads.
  return {
    jiraDetail: {
      selectedJiraIssue: state.selectedJiraIssue,
      jiraDetailSourceContext: state.jiraDetailSourceContext
    },
    sourceHosts: {
      jiraTaskSourceContext: state.jiraTaskSourceContext,
      accountBackedTaskSourceHostId: state.accountBackedTaskSourceHostId
    },
    jiraView: {
      jiraBoardViewMode: state.jiraBoardViewMode,
      setJiraBoardViewMode: state.setJiraBoardViewMode,
      jiraSelectedBoard: state.jiraSelectedBoard
    },
    jiraLoad: { setJiraRefreshNonce: vi.fn() },
    composerActions: {
      jiraIssueAttachmentIndex: {},
      handleOpenOrUseJiraItem: vi.fn()
    }
  } as unknown as BoardModeGroups
}

function Harness({ state }: { state: BoardModeGroups }): React.JSX.Element {
  const boardMode = useJiraBoardMode(state)
  return (
    <div>
      <output data-testid="active-board">{boardMode.activeBoard?.boardId ?? 'none'}</output>
      <button type="button" onClick={boardMode.reportRuntimeBoardUnavailable}>
        runtime-missing
      </button>
      <button type="button" onClick={boardMode.retryBoard}>
        retry
      </button>
      <button type="button" onClick={boardMode.showIssueList}>
        user-list
      </button>
    </div>
  )
}

function activeBoard(): string | null {
  return screen.getByTestId('active-board').textContent
}

afterEach(() => {
  cleanup()
  localStorage.clear()
})

describe('useJiraBoardMode', () => {
  it('falls back to the issue list in memory when the runtime cannot serve the board', () => {
    const state = model({})
    render(<Harness state={state} />)
    expect(activeBoard()).toBe('42')

    fireEvent.click(screen.getByRole('button', { name: 'runtime-missing' }))

    expect(activeBoard()).toBe('none')
    // Why the assertion: recording the capability miss as a view preference is what left a
    // device on the issue list for good, with nothing but a toast to explain it.
    expect(state.jiraView.setJiraBoardViewMode).not.toHaveBeenCalled()
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
  })

  it('brings the board back on retry once the runtime supports it', () => {
    render(<Harness state={model({})} />)

    fireEvent.click(screen.getByRole('button', { name: 'runtime-missing' }))
    expect(activeBoard()).toBe('none')

    fireEvent.click(screen.getByRole('button', { name: 'retry' }))
    expect(activeBoard()).toBe('42')
  })

  it("drops a host's capability miss when the serving runtime changes", () => {
    const state = model({})
    const { rerender } = render(<Harness state={state} />)

    fireEvent.click(screen.getByRole('button', { name: 'runtime-missing' }))
    expect(activeBoard()).toBe('none')

    rerender(
      <Harness
        state={{
          ...state,
          sourceHosts: { ...state.sourceHosts, accountBackedTaskSourceHostId: 'runtime:upgraded' }
        }}
      />
    )

    expect(activeBoard()).toBe('42')
  })

  it('still records an explicit switch to the issue list', () => {
    const state = model({})
    render(<Harness state={state} />)

    fireEvent.click(screen.getByRole('button', { name: 'user-list' }))

    expect(state.jiraView.setJiraBoardViewMode).toHaveBeenCalledWith('list')
  })
})

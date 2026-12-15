import type { IpcHandleRegistrar } from './lazy-ipc-handle-group'
import type { JiraBoardIssuePageRequest, JiraSiteSelection } from '../../shared/jira/jira-types'
import { getBoardOverview, listBoardIssues, listBoards } from '../jira/jira-board-queries'
import { getIssueSprintAssignment } from '../jira/jira-sprint-queries'

function normalizeBoardSiteSelection(value: unknown): JiraSiteSelection | undefined {
  if (typeof value !== 'string') {
    return undefined
  }
  const siteId = value.trim()
  return siteId ? siteId : undefined
}

function normalizeBoardName(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined
  }
  const name = value.trim()
  return name ? name : undefined
}

/** Registers the Jira board and custom-field IPC handlers. */
export function registerJiraBoardHandlers(ipc: IpcHandleRegistrar): void {
  ipc.handle(
    'jira:listBoards',
    async (_event, args?: { siteId?: JiraSiteSelection; name?: string }) => {
      return listBoards(normalizeBoardSiteSelection(args?.siteId), normalizeBoardName(args?.name))
    }
  )

  ipc.handle('jira:getBoardOverview', async (_event, args: { boardId: string; siteId: string }) => {
    if (
      typeof args?.boardId !== 'string' ||
      !args.boardId.trim() ||
      typeof args?.siteId !== 'string' ||
      !args.siteId.trim()
    ) {
      throw new Error('Board ID and Jira site are required.')
    }
    return getBoardOverview(args.boardId.trim(), args.siteId.trim())
  })

  ipc.handle('jira:listBoardIssues', async (_event, args: JiraBoardIssuePageRequest) => {
    if (
      typeof args?.boardId !== 'string' ||
      !args.boardId.trim() ||
      typeof args?.siteId !== 'string' ||
      !args.siteId.trim() ||
      (args.scope !== 'backlog' && args.scope !== 'sprint') ||
      (args.scope === 'sprint' && (typeof args.sprintId !== 'string' || !args.sprintId.trim()))
    ) {
      return { issues: [], startAt: 0, nextPageToken: null, total: 0, isLast: true }
    }
    return listBoardIssues({
      ...args,
      boardId: args.boardId.trim(),
      siteId: args.siteId.trim()
    })
  })

  ipc.handle(
    'jira:getIssueSprintAssignment',
    async (_event, args: { key: string; siteId?: string; boardId?: string }) => {
      if (typeof args?.key !== 'string' || !args.key.trim()) {
        throw new Error('Issue key is required.')
      }
      return getIssueSprintAssignment({
        key: args.key.trim(),
        siteId: normalizeBoardSiteSelection(args.siteId),
        boardId: normalizeBoardName(args.boardId)
      })
    }
  )
}

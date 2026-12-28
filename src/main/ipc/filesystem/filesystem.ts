import { ipcMain, shell } from 'electron'
import type { Store } from '../../persistence/loading-store/store'
import type { CommitMessageAgentEnvironmentResolvers } from '../../text-generation/execution/commit-message-agent-environment'
import { createSenderScopedRequestCancellations } from '../renderer-requests/sender-scoped-request-cancellation'
import { registerLazyIpcHandleGroup, type IpcHandleRegistrar } from '../lazy-ipc-handle-group'
import {
  createFilesystemHandlerContext,
  type FilesystemHandlerContext
} from './filesystem-handler-context'
import { registerLazyFilesystemSecondaryHandlers } from './lazy-filesystem-secondary-handlers'
import { registerFilesystemWriteHandlersOn } from './mutations/filesystem-write-ipc-registration'
import { registerFilesystemReadAndSearchHandlersOn } from './reads/filesystem-read-ipc-registration'
import {
  registerFilesystemGitHandlersOn,
  type LazyFilesystemIpcGroupRegistrar
} from './source-control/filesystem-git-ipc-registration'

const FILE_WATCH_CHANNELS = ['fs:watchFile', 'fs:unwatchFile'] as const

// Why: the fork's workspace path index channels load with the search group's single lazy import.
const WORKSPACE_PATH_SEARCH_CHANNELS = [
  'fs:searchFilePaths',
  'fs:acquireQuickOpenPathInventoryLease',
  'fs:releaseQuickOpenPathInventoryLease',
  'fs:exportWorkspacePathSearchInstrumentation',
  'fs:getWorkspacePathSearchDiagnosticsSummary'
] as const

function clearChannels(channels: readonly string[]): void {
  for (const channel of channels) {
    ipcMain.removeHandler(channel)
  }
}

const registerLazyWithPathSearch: LazyFilesystemIpcGroupRegistrar = (channels, load) => {
  const widened = channels.includes('fs:listFiles')
    ? [...channels, ...WORKSPACE_PATH_SEARCH_CHANNELS.filter((c) => !channels.includes(c))]
    : channels
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the lazy group signature passes the registrar into the loader.
  registerLazyIpcHandleGroup(widened, load as (ipc: IpcHandleRegistrar) => Promise<void>)
}

export function registerFilesystemHandlers(
  store: Store,
  commitMessageAgentEnv?: CommitMessageAgentEnvironmentResolvers,
  beforeEditorSave?: FilesystemHandlerContext['beforeEditorSave']
): void {
  const context: FilesystemHandlerContext = {
    ...createFilesystemHandlerContext(
      store,
      commitMessageAgentEnv,
      createSenderScopedRequestCancellations(),
      createSenderScopedRequestCancellations()
    ),
    beforeEditorSave,
    trashItem: (targetPath) => shell.trashItem(targetPath)
  }

  clearChannels(WORKSPACE_PATH_SEARCH_CHANNELS)
  registerFilesystemReadAndSearchHandlersOn(context, ipcMain, registerLazyWithPathSearch)
  registerFilesystemWriteHandlersOn(context, ipcMain, registerLazyIpcHandleGroup)

  registerFilesystemGitHandlersOn(context, ipcMain, registerLazyIpcHandleGroup)
  registerLazyFilesystemSecondaryHandlers(context)

  clearChannels(FILE_WATCH_CHANNELS)
  registerLazyIpcHandleGroup(FILE_WATCH_CHANNELS, async (ipc) => {
    const { registerFileWatchHandlers } = await import('./watchers/filesystem-file-watch')
    registerFileWatchHandlers(store, ipc)
  })
}

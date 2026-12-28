import { useCallback } from 'react'
import { toast } from 'sonner'
import { fileExplorerOwnerReadOnly } from '@/lib/files/explorer/file-explorer-types'
import { basename, dirname, joinPath } from '@/lib/path'
import {
  EditorPathMoveRetargetError,
  executeOpenEditorPathMove
} from '@/lib/editor/file-operations/execute-open-editor-path-move'
import { runtimePathExists } from '@/runtime/files/metadata/runtime-file-metadata-client'
import {
  commitFileExplorerOp,
  startFileExplorerOp
} from '@/lib/files/explorer/fileExplorerUndoRedo'
import type { FileExplorerOperationOwner } from '@/lib/files/explorer/file-explorer-types'
import { captureFileExplorerOperationGuard } from '@/lib/files/explorer/file-explorer-operation-owner'
import { classifyMoveDestination } from './file-explorer-move-copy-paths'
import { fileExplorerGuardContext } from './file-explorer-copy-into-dir'
import { awaitUndoAfterFileOperation } from './undo-after-file-operation'
import { translate } from '@/i18n/i18n'

export function extractIpcErrorMessage(err: unknown, fallback: string): string {
  if (!(err instanceof Error)) {
    return fallback
  }
  const match = err.message.match(/Error invoking remote method '[^']*': (?:Error: )?(.+)/)
  return match ? match[1] : err.message
}

export function isPathCollisionError(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.message.includes('EEXIST') ||
      err.message.includes('ENOTEMPTY') ||
      err.message.includes('already exists'))
  )
}

export function pathCollisionMessage(name: string): string {
  return translate(
    'fileExplorer.moveCopy.collision',
    "An item named '{{name}}' already exists in that folder.",
    { name }
  )
}

function describeMoveFailure(err: unknown, fileName: string): string {
  return !(err instanceof EditorPathMoveRetargetError) && isPathCollisionError(err)
    ? pathCollisionMessage(fileName)
    : extractIpcErrorMessage(
        err,
        translate('components.toastFallbacks.fileMoveFailed', "Failed to move '{{name}}'.", {
          name: fileName
        })
      )
}

export type FileExplorerMoveResult =
  | { status: 'moved' }
  | { status: 'skipped' }
  | { status: 'failed'; message: string }

type UseFileExplorerMovePathParams = {
  worktreePath: string | null
  activeWorktreeId: string | null
  refreshDir: (dirPath: string) => Promise<void>
  getOperationOwnerForPath: (path: string) => FileExplorerOperationOwner | undefined
}

export async function moveFileExplorerPath(
  {
    worktreePath,
    activeWorktreeId,
    refreshDir,
    getOperationOwnerForPath
  }: UseFileExplorerMovePathParams,
  sourcePath: string,
  destDir: string
): Promise<FileExplorerMoveResult> {
  if (!worktreePath || !activeWorktreeId) {
    return { status: 'skipped' }
  }
  if (classifyMoveDestination(sourcePath, destDir) !== 'allowed') {
    return { status: 'skipped' }
  }
  const fileName = basename(sourcePath),
    sourceDir = dirname(sourcePath)
  const newPath = joinPath(destDir, fileName)
  const operationOwner = getOperationOwnerForPath(sourcePath)
  if (fileExplorerOwnerReadOnly(operationOwner)) {
    return { status: 'skipped' }
  }

  const started = startFileExplorerOp()
  awaitUndoAfterFileOperation()
  try {
    const operationGuard = captureFileExplorerOperationGuard(activeWorktreeId, operationOwner)
    const context = fileExplorerGuardContext(operationGuard, activeWorktreeId, worktreePath)
    if (await runtimePathExists(context, newPath)) {
      started.end()
      return { status: 'failed', message: pathCollisionMessage(fileName) }
    }
    operationGuard.assertCurrent()
    await executeOpenEditorPathMove({
      context,
      fromPath: sourcePath,
      toPath: newPath,
      worktreeId: activeWorktreeId,
      worktreePath
    })
    commitFileExplorerOp(started, {
      undo: async () => {
        operationGuard.assertCurrent()
        await executeOpenEditorPathMove({
          context,
          fromPath: newPath,
          toPath: sourcePath,
          worktreeId: activeWorktreeId,
          worktreePath
        })
        await Promise.all([refreshDir(destDir), refreshDir(sourceDir)])
      },
      redo: async () => {
        operationGuard.assertCurrent()
        await executeOpenEditorPathMove({
          context,
          fromPath: sourcePath,
          toPath: newPath,
          worktreeId: activeWorktreeId,
          worktreePath
        })
        await Promise.all([refreshDir(sourceDir), refreshDir(destDir)])
      }
    })
    started.end()
  } catch (err) {
    started.end()
    return { status: 'failed', message: describeMoveFailure(err, fileName) }
  }
  await Promise.all([refreshDir(sourceDir), refreshDir(destDir)]).catch(() => {})
  return { status: 'moved' }
}

export function useFileExplorerMovePath({
  worktreePath,
  activeWorktreeId,
  refreshDir,
  getOperationOwnerForPath
}: UseFileExplorerMovePathParams): (
  sourcePath: string,
  destDir: string
) => Promise<FileExplorerMoveResult> {
  return useCallback(
    (sourcePath: string, destDir: string) =>
      moveFileExplorerPath(
        { worktreePath, activeWorktreeId, refreshDir, getOperationOwnerForPath },
        sourcePath,
        destDir
      ),
    [worktreePath, activeWorktreeId, refreshDir, getOperationOwnerForPath]
  )
}

type UseFileExplorerMoveDropParams = {
  movePath: (sourcePath: string, destDir: string) => Promise<FileExplorerMoveResult>
  setDropTargetDir: (dir: string | null) => void
}

export function useFileExplorerMoveDrop({
  movePath,
  setDropTargetDir
}: UseFileExplorerMoveDropParams): (sourcePath: string, destDir: string) => void {
  return useCallback(
    (sourcePath: string, destDir: string) => {
      setDropTargetDir(null)
      void movePath(sourcePath, destDir).then((result) => {
        if (result.status === 'failed') {
          toast.error(result.message)
        }
      })
    },
    [movePath, setDropTargetDir]
  )
}

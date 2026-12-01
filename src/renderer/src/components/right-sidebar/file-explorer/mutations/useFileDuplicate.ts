import { useCallback } from 'react'
import { toast } from 'sonner'
import { basename, dirname } from '@/lib/path'
import type { TreeNode } from '../tree/file-explorer-types'
import { copyFileIntoDir, fileExplorerGuardContext } from './file-explorer-copy-into-dir'
import { extractIpcErrorMessage } from './useFileExplorerMoveDrop'
import { captureFileExplorerOperationGuard } from '../navigation/file-explorer-operation-owner'
import { translate } from '@/i18n/i18n'
import { copyNameCandidate } from '../../../../../../shared/file-import/import-copy-name'

type UseFileDuplicateParams = {
  activeWorktreeId: string | null
  worktreePath: string | null
  refreshDir: (dirPath: string) => Promise<void>
}

export function useFileDuplicate({
  activeWorktreeId,
  worktreePath,
  refreshDir
}: UseFileDuplicateParams): (node: TreeNode) => void {
  return useCallback(
    (node: TreeNode) => {
      if (node.isDirectory || !worktreePath) {
        return
      }
      const dir = dirname(node.path)
      const name = basename(node.path)
      const failedMessage = (err: unknown): string =>
        extractIpcErrorMessage(
          err,
          translate(
            'components.toastFallbacks.fileDuplicateFailed',
            "Failed to duplicate '{{name}}'.",
            { name }
          )
        )

      const run = async (): Promise<void> => {
        try {
          const operationGuard = captureFileExplorerOperationGuard(
            activeWorktreeId,
            node.operationOwner
          )
          await copyFileIntoDir({
            context: fileExplorerGuardContext(operationGuard, activeWorktreeId, worktreePath),
            operationGuard,
            sourcePath: node.path,
            destDir: dir
          })
        } catch (err) {
          toast.error(failedMessage(err))
          return
        }
        const context = {
          target: operationGuard.route.target,
          worktreeId: activeWorktreeId,
          worktreePath,
          connectionId: operationGuard.route.connectionId,
          expectedExecutionHostId: operationGuard.route.expectedExecutionHostId,
          expectedSshTargetId: operationGuard.route.expectedSshTargetId,
          expectedSshConnectionGeneration: operationGuard.route.expectedSshConnectionGeneration
        }
        // Find an available copy name; the exclusive copy below handles concurrent creation races.
        let n = 1
        let candidate = joinPath(dir, copyNameCandidate(name, n))
        while (await runtimePathExists(context, candidate)) {
          n += 1
          candidate = joinPath(dir, copyNameCandidate(name, n))
        }

        // Another process can claim the name after pathExists; retry exclusive-copy EEXIST failures with a bounded new-name search.
        const MAX_RETRIES = 10
        let retries = 0
        while (true) {
          try {
            operationGuard.assertCurrent()
            await copyRuntimePath(context, node.path, candidate)
            break
          } catch (err) {
            const isEexist =
              err instanceof Error &&
              (err.message.includes('EEXIST') || err.message.includes('already exists'))
            if (isEexist && retries < MAX_RETRIES) {
              n += 1
              candidate = joinPath(dir, copyNameCandidate(name, n))
              retries += 1
              continue
            }
            toast.error(
              extractIpcErrorMessage(
                err,
                translate(
                  'components.toastFallbacks.fileDuplicateFailed',
                  "Failed to duplicate '{{name}}'.",
                  { name }
                )
              )
            )
            return
          }
        }

        // Refresh failures must not report an already-successful copy as failed.
        try {
          await refreshDir(dir)
        } catch {}
      }
      void run()
    },
    [activeWorktreeId, worktreePath, refreshDir]
  )
}

import type { MutableRefObject } from 'react'
import { createNonSecureContextUuid as createBrowserUuid } from '#shared/identifiers/non-secure-context-uuid'
import { QUICK_OPEN_LISTING_MAX_RESULTS } from '#shared/quick-open/quick-open-listing-limits'
import { isRemoteFileListingNearByteLimit } from './file-actions/quick-open/quick-open-capped-local-listing'
import { cancelRuntimeFileList, listRuntimeFiles } from '@/runtime/runtime-file-client'
import { runtimeTargetForOwnerEnvironment } from '../runtime/rpc/targets/runtime-client-target'
import type { FileExplorerOperationOwner } from '@/lib/files/explorer/file-explorer-types'
import {
  NO_LISTING,
  cleanRuntimeFileListError,
  type RuntimeFileListing
} from './runtime-path-search-request'

/** Starts the unscoped browse listing and returns its cleanup; the caller owns the guards. */
export function startRuntimeUnscopedFileListing(args: {
  requestKey: string
  requestScopeKey: string
  requestDisplayScopeKey: string
  worktreeId: string
  worktreePath: string
  runtimeEnvironmentId: string | null
  connectionId: string | undefined
  excludePaths: string[] | undefined
  operationOwnerRef: MutableRefObject<FileExplorerOperationOwner>
  setListing: (value: RuntimeFileListing) => void
  setListedOperationOwner: (value: FileExplorerOperationOwner) => void
  setLoadError: (value: string | null) => void
  setVisibleLoadingRequestKey: (value: string) => void
}): () => void {
  const requestKey = args.requestKey
  let cancelled = false
  args.setLoadError(null)
  const requestToken = createBrowserUuid()
  const requestAbortController = new AbortController()
  const requestOperationOwner = args.operationOwnerRef.current
  const requestContext = {
    target: runtimeTargetForOwnerEnvironment(args.runtimeEnvironmentId),
    worktreeId: args.worktreeId,
    worktreePath: args.worktreePath,
    connectionId: args.connectionId
  }
  // Why no feedback delay here, unlike a query-scoped replacement: an unscoped browse has no
  // previous page to keep, so a blank files array would read as "no files match" meanwhile.
  args.setVisibleLoadingRequestKey(requestKey)
  const request = listRuntimeFiles(requestContext, {
    rootPath: args.worktreePath,
    excludePaths: args.excludePaths,
    requestToken,
    maxResults: QUICK_OPEN_LISTING_MAX_RESULTS,
    signal: requestAbortController.signal
  }).then((files) => ({
    files,
    totalCount: null,
    truncated:
      files.length >= QUICK_OPEN_LISTING_MAX_RESULTS ||
      ((args.runtimeEnvironmentId !== null || args.connectionId !== undefined) &&
        isRemoteFileListingNearByteLimit(files)),
    ignoredFiles: undefined
  }))

  void request
    .then((result) => {
      if (!cancelled) {
        args.setListing({
          requestKey,
          scopeKey: args.requestScopeKey,
          displayScopeKey: args.requestDisplayScopeKey,
          query: '',
          files: result.files,
          totalCount: result.totalCount,
          truncated: result.truncated,
          ignoredFiles: result.ignoredFiles,
          operationOwner: requestOperationOwner
        })
        args.setListedOperationOwner(requestOperationOwner)
      }
    })
    .catch((error: unknown) => {
      if (!cancelled) {
        args.setListing(NO_LISTING)
        args.setLoadError(cleanRuntimeFileListError(error))
      }
    })
    .finally(() => {
      if (!cancelled) {
        args.setVisibleLoadingRequestKey('')
      }
    })

  return () => {
    cancelled = true
    requestAbortController.abort()
    cancelRuntimeFileList(requestContext, requestToken)
  }
}

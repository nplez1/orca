import { toRuntimeWorktreeSelector } from '../../rpc/targets/runtime-worktree-selector'
import { createNonSecureContextUuid as createBrowserUuid } from '../../../../../shared/identifiers/non-secure-context-uuid'
import {
  throwIfSignalAborted,
  waitForPromiseWithSignal
} from '../../../../../shared/concurrency/abort-signal-reason'
import type {
  SearchOptions,
  SearchResult
} from '../../../../../shared/file-search/code-search-types'
import type { RuntimeFileListResult } from '../../../../../shared/file-listing/runtime-file-list'
import type { RpcResultByMethod } from '../../../../../shared/rpc-contract/rpc-result-by-method'
import type { RuntimeFileOperationArgs } from '../runtime-file-client-types'
import {
  createEmptyRuntimeFileSearchResult,
  getRuntimeFileSearchRejectedField
} from './runtime-file-search-bounds'
import { validateLegacyQuickOpenRecentCandidates } from './runtime-legacy-quick-open-inventory'
import { callRuntimeRpc } from '../../rpc/calls/runtime-rpc-call'
import { RuntimeRpcCallError } from '../../rpc/calls/runtime-rpc-result'
import { searchRuntimeFilePaths as searchRuntimeFilePathResults } from '../../runtime-file-path-search-client'

export async function searchRuntimeFiles(
  context: RuntimeFileOperationArgs,
  options: SearchOptions,
  signal?: AbortSignal
): Promise<SearchResult> {
  throwIfSignalAborted(signal)
  if (getRuntimeFileSearchRejectedField(options)) {
    return createEmptyRuntimeFileSearchResult()
  }
  const target = context.target
  if (target.kind !== 'environment' || !context.worktreeId) {
    const requestToken = createBrowserUuid()
    const cancel = (): void => {
      void window.api.fs.cancelSearch({ requestToken }).catch(() => undefined)
    }
    const request = window.api.fs.search({
      ...options,
      connectionId: context.connectionId,
      requestToken
    })
    signal?.addEventListener('abort', cancel, { once: true })
    try {
      if (signal?.aborted) {
        cancel()
      }
      return await waitForPromiseWithSignal(request, signal)
    } finally {
      signal?.removeEventListener('abort', cancel)
    }
  }
  const { rootPath: _rootPath, searchLane: _searchLane, ...runtimeOptions } = options
  return callRuntimeRpc(
    target,
    'files.search',
    {
      worktree: toRuntimeWorktreeSelector(context.worktreeId),
      ...runtimeOptions
    },
    { timeoutMs: 15_000, signal }
  )
}

export async function listRuntimeFiles(
  context: RuntimeFileOperationArgs,
  args: {
    rootPath: string
    candidatePaths?: string[]
    includeIgnored?: boolean
    allowLegacyIncludeIgnored?: boolean
    followSymlinks?: boolean
    excludePaths?: string[]
    requestToken?: string
    // State a limit so a full page proves more may exist; uncapped host listings cannot distinguish a bound from a total.
    maxResults?: number
    /** Local hosts only; SSH and runtime hosts list unfiltered. */
    nameFilter?: string
    signal?: AbortSignal
  }
): Promise<string[]> {
  const target = context.target
  if (target.kind !== 'environment' || !context.worktreeId) {
    return window.api.fs.listFiles({
      ...(args.includeIgnored === undefined ? {} : { includeIgnored: args.includeIgnored }),
      ...(args.followSymlinks === undefined ? {} : { followSymlinks: args.followSymlinks }),
      ...(args.allowLegacyIncludeIgnored ? { allowLegacyIncludeIgnored: true } : {}),
      rootPath: args.rootPath,
      ...(args.candidatePaths === undefined ? {} : { candidatePaths: args.candidatePaths }),
      connectionId: context.connectionId,
      excludePaths: args.excludePaths,
      requestToken: args.requestToken,
      ...(args.maxResults === undefined ? {} : { maxResults: args.maxResults }),
      ...(args.nameFilter && !context.connectionId ? { nameFilter: args.nameFilter } : {})
    })
  }
  let includeIgnored = args.includeIgnored
  if (includeIgnored === false || args.followSymlinks || args.candidatePaths !== undefined) {
    const capability = await callRuntimeRpc<
      Extract<RpcResultByMethod['files.searchPaths'], RuntimeFileListResult>
    >(
      target,
      'files.searchPaths',
      {
        worktree: toRuntimeWorktreeSelector(context.worktreeId),
        query: '',
        limit: 1,
        mode: 'quick-open'
      },
      { timeoutMs: 5_000, signal: args.signal }
    ).catch((error: unknown) => {
      if (error instanceof RuntimeRpcCallError && error.code === 'method_not_found') {
        return null
      }
      throw error
    })
    if (
      includeIgnored === false &&
      args.allowLegacyIncludeIgnored &&
      (capability?.quickOpenSearchVersion ?? 0) < 2
    ) {
      includeIgnored = undefined
    }
    if (!(
      typeof capability?.quickOpenSearchVersion === 'number' &&
      capability.quickOpenSearchVersion >= (args.candidatePaths === undefined ? 2 : 3)
    )) {
      if (args.candidatePaths !== undefined && includeIgnored !== false && !args.followSymlinks) {
        return validateLegacyQuickOpenRecentCandidates({
          target,
          worktreeId: context.worktreeId,
          worktreePath: context.worktreePath,
          excludePaths: args.excludePaths,
          candidatePaths: args.candidatePaths,
          signal: args.signal
        })
      }
      if (includeIgnored === false || args.followSymlinks) {
        throw new Error('Update the remote host to use Quick Open listing options.')
      }
    }
  }
  return callRuntimeRpc(
    target,
    'files.listAll',
    {
      worktree: toRuntimeWorktreeSelector(context.worktreeId),
      ...(args.candidatePaths === undefined ? {} : { candidatePaths: args.candidatePaths }),
      ...(includeIgnored === undefined ? {} : { includeIgnored }),
      ...(args.followSymlinks === undefined ? {} : { followSymlinks: args.followSymlinks }),
      excludePaths: args.excludePaths,
      // Optional on the host schema since #17954; an older host strips it and keeps its own default.
      ...(args.maxResults === undefined ? {} : { maxResults: args.maxResults })
    },
    { timeoutMs: 15_000, ...(args.signal === undefined ? {} : { signal: args.signal }) }
  )
}

export async function searchRuntimeFilePaths(
  context: RuntimeFileOperationArgs,
  args: {
    query: string
    limit?: number
    includeIgnored?: boolean
    allowLegacyIncludeIgnored?: boolean
    followSymlinks?: boolean
    excludePaths?: string[]
    requestToken?: string
    signal?: AbortSignal
    refresh?: boolean
    /** Root-relative folder; only paired hosts apply it. */
    scopePath?: string
  }
): Promise<{ files: string[]; truncated: boolean }> {
  const result = await searchRuntimeFilePathResults(context, args)
  return { files: result.files, truncated: result.truncated }
}

/**
 * Best-effort abort of an in-flight listRuntimeFiles call (#7721). Switching
 * workspaces must stop the previous workspace's full-tree scan — over SSH an
 * abandoned scan keeps loading the relay and starves fs.readDir/fs.stat.
 */
export function cancelRuntimeFileList(
  context: RuntimeFileOperationArgs,
  requestToken: string
): void {
  const target = context.target
  if (target.kind !== 'environment' || !context.worktreeId) {
    void window.api.fs.cancelListFiles({ requestToken }).catch(() => {
      /* cancellation is advisory; the request path has its own timeouts */
    })
  }
  // Environment runtimes bound files.listAll with their own RPC timeout.
}

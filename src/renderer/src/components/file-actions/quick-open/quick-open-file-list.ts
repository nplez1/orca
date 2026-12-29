/* oxlint-disable react-doctor/no-adjust-state-on-prop-change -- Why: quick-open file lists are fetched over local or SSH runtime IPC, so loading/error/results track the request lifecycle. */
import { workspaceFileRoot } from '@/lib/files/search/workspace-file-root'
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  isQuickOpenQueryTooLarge,
  isQuickOpenRemoteQueryTooLarge
} from '../../../../../shared/quick-open/quick-open-path-search'
import type { PathSearchMode } from '../../../../../shared/quick-open/quick-open-path-search'
import type { RuntimeFileListState } from '../../runtime-file-list-state'
import { createRuntimePathSearchScheduler } from '../../runtime-path-search-scheduler'
import { startRuntimeUnscopedFileListing } from '../../runtime-file-listing-fallback'
import { resolveRuntimeFileListDerivedState } from '../../runtime-file-list-derived-state'
import { useRuntimePathSearchSchedulerLifecycle } from '../../use-runtime-path-search-scheduler-lifecycle'
import { NO_LISTING, scheduleRuntimeFilePathSearch } from '../../runtime-path-search-request'
import { useQuickOpenRecentListing } from '../../quick-open-recent-file-merge'
import { useCappedListingHostSearch } from './quick-open-capped-local-listing'
import { getRuntimeFileListTarget, useKeyedExcludeRequest } from './quick-open-file-list-target'

function resolveCappedHostSearch(
  active: boolean,
  isRemoteHost: boolean,
  query: string | undefined
): { query: string; skipped: boolean } {
  const trimmed = active ? (query?.trim() ?? '') : ''
  const skipped = isRemoteHost && isQuickOpenRemoteQueryTooLarge(trimmed)
  return { query: skipped ? '' : trimmed, skipped }
}

import { useAppStoreKey } from '@/store/use-app-store-keys'
import { useFileListWorktree } from '@/store/workspaces/selection/use-selected-worktree'
import { useWorktreesForRepo } from '@/store/slices/worktrees/listing/use-worktree-catalog'
import type { FileExplorerOperationOwner } from '@/lib/files/explorer/file-explorer-types'
import {
  getFileExplorerOwnerUnresolvedMessage,
  getFileExplorerOperationRoute,
  useFileListOperationOwner
} from '@/lib/files/explorer/file-explorer-operation-owner'

export type { RuntimeFileListState }

export function useRuntimeFileListForWorktree({
  enabled,
  worktreeId,
  query,
  queryMode = 'quick-open',
  queryLimit = 32,
  includeIgnoredFiles,
  includeDotfiles = true,
  whenCapped,
  refreshNonce = 0,
  scopePath,
  recentPaths,
  queryInputAt
}: {
  enabled: boolean
  worktreeId: string | null
  query?: string
  /** Matcher the host uses for a query-scoped search; ignored for an unscoped listing. */
  queryMode?: PathSearchMode
  /** Bounded page size for a query-scoped search. */
  queryLimit?: number
  /**
   * Retained for the Explorer caller. A local typed query is always answered by the index-backed
   * host path search, so the capped-listing host re-list this once gated is superseded.
   */
  hostFilterWhenCapped?: boolean
  /** Scope for a query-scoped search; the Explore pane passes its visibility settings. */
  includeIgnoredFiles?: boolean
  includeDotfiles?: boolean
  /** Renderer-monotonic timestamp captured by the controlled input change handler. */
  queryInputAt?: number
  /** When a capped remote listing should fall back to a host scan for the typed query. */
  whenCapped?: 'filter-on-host' | 'search-host'
  /** Bump to force a fresh listing even when the query and scope stay unchanged. */
  refreshNonce?: number
  /** Root-relative folder a paired host's path search is limited to. */
  scopePath?: string
  /**
   * Recently opened paths the caller offers for the listing; each is validated against the host
   * before it is shown, so one that no longer exists never reads as an openable file.
   */
  recentPaths?: readonly string[]
}): RuntimeFileListState {
  // Why: folder workspaces live in the known-worktree catalog, not worktreesByRepo.
  const worktree = useFileListWorktree(worktreeId)
  const worktreePath = workspaceFileRoot(worktree)
  const repoWorktrees = useWorktreesForRepo(worktree?.repoId ?? null)
  const [listing, setListing] = useState(NO_LISTING)
  const [visibleLoadingRequestKey, setVisibleLoadingRequestKey] = useState('')
  const [requestOutcome, setRequestOutcome] = useState({
    requestKey: '',
    correlationId: '',
    pending: false
  })
  const [loadError, setLoadError] = useState<string | null>(null)
  const [listedOperationOwner, setListedOperationOwner] = useState<FileExplorerOperationOwner>({
    kind: 'unresolved'
  })
  const [searchScheduler] = useState(createRuntimePathSearchScheduler)
  const consumerIdRef = useRef<string | null>(null)
  const consumerSequenceRef = useRef(0)
  const loadingTimerRef = useRef<number | null>(null)

  const target = useMemo(
    () => getRuntimeFileListTarget(worktreeId, worktreePath, repoWorktrees),
    [repoWorktrees, worktreeId, worktreePath]
  )
  const excludeRequest = useKeyedExcludeRequest(target.excludeRequest)

  const operationOwner = useFileListOperationOwner(worktreeId)
  const operationOwnerKey = JSON.stringify(operationOwner)
  const operationOwnerRef = useRef(operationOwner)
  operationOwnerRef.current = operationOwner
  const operationRoute = getFileExplorerOperationRoute(operationOwner)
  const operationRouteAvailable = operationRoute !== null
  const connectionId = operationRoute?.connectionId
  const runtimeEnvironmentId =
    operationOwner.kind === 'runtime' ? operationOwner.environmentId : null
  const activeTargetStatus = useAppStoreKey('sshConnectionStates', (sshConnectionStates) =>
    connectionId ? sshConnectionStates.get(connectionId)?.status : undefined
  )
  const connectionPending = ['connecting', 'deploying-relay', 'reconnecting'].includes(
    activeTargetStatus ?? ''
  )
  const usesRuntimeEnvironmentRpc = runtimeEnvironmentId !== null
  const hasRemoteHost = usesRuntimeEnvironmentRpc || connectionId !== undefined
  const trimmedQuery = query?.trim() ?? ''
  // Why: Quick Open's `search-host` keeps the full remote listing and asks the host only past its cap.
  const cappedHostSearchMode = whenCapped === 'search-host' && hasRemoteHost
  // Why: a remote host cannot browse unscoped, but a local workspace can — keeping the unscoped
  // listing until the user types is what lets Quick Open show files the moment it opens.
  const usesRuntimePathSearch =
    !cappedHostSearchMode && query !== undefined && (hasRemoteHost || trimmedQuery.length > 0)
  const remoteQuery = usesRuntimePathSearch ? trimmedQuery : ''
  // Only a paired host applies the folder; elsewhere a new folder must not repeat the listing.
  const hostScopePath = usesRuntimePathSearch && runtimeEnvironmentId ? scopePath : undefined
  const remoteQueryTooLarge =
    usesRuntimePathSearch &&
    // Why: a local search never crosses the host's compact remote frame, so it gets the byte limit.
    (hasRemoteHost
      ? isQuickOpenRemoteQueryTooLarge(remoteQuery)
      : isQuickOpenQueryTooLarge(remoteQuery))
  const requestDisplayScopeKey = useMemo(
    () =>
      JSON.stringify({
        worktreePath,
        operationOwnerKey,
        excludeKey: excludeRequest.key,
        targetStatus: activeTargetStatus ?? '',
        queryMode,
        includeIgnoredFiles: includeIgnoredFiles ?? true,
        includeDotfiles,
        refreshNonce,
        scopePath: hostScopePath ?? ''
      }),
    [
      activeTargetStatus,
      excludeRequest.key,
      hostScopePath,
      includeDotfiles,
      includeIgnoredFiles,
      operationOwnerKey,
      queryMode,
      refreshNonce,
      worktreePath
    ]
  )
  const {
    requestScopeKey,
    requestKey,
    currentListing,
    previousResults,
    searching,
    pathSearchEnabled,
    querySchedulerScope,
    loading,
    visibleLoadError
  } = resolveRuntimeFileListDerivedState({
    listing,
    queryMode,
    usesRuntimePathSearch,
    remoteQuery,
    remoteQueryTooLarge,
    requestDisplayScopeKey,
    queryLimit,
    requestOutcome,
    visibleLoadingRequestKey,
    browseCapable: Boolean(worktreeId) && Boolean(worktreePath),
    enabled,
    targetCanList: target.canList,
    operationRouteAvailable,
    loadError
  })
  const includeIgnoredSetting = useAppStoreKey(
    'settings',
    (settings) => settings?.showGitIgnoredFiles ?? true
  )
  const includeIgnored = includeIgnoredFiles ?? includeIgnoredSetting
  const followSymlinks = useAppStoreKey(
    'settings',
    (settings) => settings?.followSymlinkedDirectories ?? false
  )
  const listingIncomplete =
    cappedHostSearchMode &&
    (loadError !== null ||
      listing.truncated ||
      (listing.requestKey === requestKey && listing.files.length === 0))
  const cappedHostSearch = resolveCappedHostSearch(
    enabled && cappedHostSearchMode && listingIncomplete,
    hasRemoteHost,
    query
  )
  const hostSearch = useCappedListingHostSearch({
    query: cappedHostSearch.query,
    listingKey: requestKey,
    worktreeId,
    worktreePath,
    runtimeEnvironmentId,
    connectionId,
    includeIgnored,
    followSymlinks,
    excludePaths: excludeRequest.paths
  })
  const publishListing = useQuickOpenRecentListing({
    enabled,
    requestKey,
    recentPaths,
    publish: setListing,
    host: { runtimeEnvironmentId, worktreeId, worktreePath, connectionId },
    scope: { excludeRequest, includeIgnoredFiles, includeDotfiles }
  })
  useRuntimePathSearchSchedulerLifecycle({
    searchScheduler,
    querySchedulerScope,
    loadingTimerRef,
    setVisibleLoadingRequestKey
  })
  useEffect(() => {
    if (!pathSearchEnabled || !worktreeId || !worktreePath) {
      return
    }
    scheduleRuntimeFilePathSearch({
      searchScheduler,
      requestKey,
      requestScopeKey,
      requestDisplayScopeKey,
      worktreeId,
      worktreePath,
      remoteQuery,
      scopePath: hostScopePath,
      queryInputAt,
      queryMode,
      queryLimit,
      connectionId,
      runtimeEnvironmentId,
      usesRuntimeEnvironmentRpc,
      includeIgnoredFiles,
      includeDotfiles,
      excludePaths: excludeRequest.paths.length > 0 ? excludeRequest.paths : undefined,
      consumerIdRef,
      consumerSequenceRef,
      operationOwnerRef,
      loadingTimerRef,
      setRequestOutcome,
      setLoadError,
      setVisibleLoadingRequestKey,
      setListing: publishListing,
      setListedOperationOwner
    })
  }, [
    connectionId,
    excludeRequest,
    hostScopePath,
    includeDotfiles,
    includeIgnoredFiles,
    operationOwnerKey,
    pathSearchEnabled,
    publishListing,
    queryInputAt,
    queryLimit,
    queryMode,
    remoteQuery,
    requestDisplayScopeKey,
    requestKey,
    requestScopeKey,
    runtimeEnvironmentId,
    searchScheduler,
    usesRuntimeEnvironmentRpc,
    worktreeId,
    worktreePath
  ])

  useEffect(() => {
    if (usesRuntimePathSearch) {
      return
    }
    if (!enabled) {
      setListedOperationOwner({ kind: 'unresolved' })
      setVisibleLoadingRequestKey('')
      return
    }
    if (!target.canList || !worktreeId || !worktreePath || !operationRouteAvailable) {
      setListing(NO_LISTING)
      setListedOperationOwner({ kind: 'unresolved' })
      setLoadError(!operationRouteAvailable ? getFileExplorerOwnerUnresolvedMessage() : null)
      setVisibleLoadingRequestKey('')
      return
    }

    return startRuntimeUnscopedFileListing({
      requestKey,
      requestScopeKey,
      requestDisplayScopeKey,
      worktreeId,
      worktreePath,
      runtimeEnvironmentId,
      connectionId,
      excludePaths: excludeRequest.paths.length > 0 ? excludeRequest.paths : undefined,
      operationOwnerRef,
      setListing: publishListing,
      setListedOperationOwner,
      setLoadError,
      setVisibleLoadingRequestKey
    })
  }, [
    connectionId,
    enabled,
    excludeRequest,
    operationOwnerKey,
    operationRouteAvailable,
    publishListing,
    requestDisplayScopeKey,
    requestKey,
    requestScopeKey,
    runtimeEnvironmentId,
    target.canList,
    usesRuntimePathSearch,
    worktreeId,
    worktreePath
  ])

  const hostSearchActive = cappedHostSearchMode && cappedHostSearch.query.length > 0
  const finalLoadError = hostSearchActive
    ? listing.files.length === 0
      ? (hostSearch.error ?? null)
      : null
    : visibleLoadError
  return {
    files: currentListing.files,
    loading: (loading && !previousResults) || connectionPending,
    searching,
    previousResults,
    resultQuery: currentListing.query,
    correlationId: currentListing.correlationId,
    workspacePathSearch: currentListing.workspacePathSearch,
    scopeIdentity: currentListing.displayScopeKey,
    loadError: finalLoadError,
    truncated: cappedHostSearchMode
      ? finalLoadError
        ? false
        : (hostSearch.truncated ?? currentListing.truncated)
      : previousResults
        ? false
        : currentListing.truncated,
    totalCount: previousResults ? null : currentListing.totalCount,
    ignoredFiles: currentListing.ignoredFiles,
    hostSearch: cappedHostSearchMode ? hostSearch : undefined,
    recentError: currentListing.recentError,
    operationOwner: currentListing.operationOwner ?? listedOperationOwner,
    querySkipped:
      (enabled && usesRuntimePathSearch && remoteQueryTooLarge) || cappedHostSearch.skipped
  }
}

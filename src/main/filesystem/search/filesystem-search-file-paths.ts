import { sep } from 'node:path'
import type { Store } from '../../persistence/loading-store/store'
import type { RuntimeStore } from '../../runtime/construction/runtime-store-contract'
import type { WorkspacePathSearchQueryMetrics } from '#shared/workspace-path-search-instrumentation'
import { hasDotfileAncestry } from '#shared/workspace-path-catalog'
import { fileListingCancellationError } from '#shared/file-listing/file-listing-cancellation'
import {
  buildExcludePathPrefixes,
  buildRgArgsForQuickOpen
} from '#shared/quick-open/quick-open-filter'
import {
  isQuickOpenQueryTooLarge,
  NameFilterPathMatcher,
  QuickOpenPathRanker,
  type PathSearchMatcher,
  type PathSearchMode
} from '#shared/quick-open/quick-open-path-search'
import {
  RipgrepLaunchFailureError,
  RipgrepUnavailableError
} from '#shared/ripgrep/ripgrep-process-availability'
import {
  createNormalizedPathInsideOrEqualMatcher,
  normalizeRuntimePathForComparison
} from '#shared/file-access/cross-platform-path'
import { resolveBundledRipgrepWslRouting } from '../../ripgrep/bundled-ripgrep-wsl-routing'
import { resolveAuthorizedPath } from '../access/filesystem-auth'
import { isFolderProjectRoot } from '../../ipc/folder-project-root'
import { getLocalGitOptionsForRegisteredWorktree } from '../../workspaces/execution-host/local-worktree-runtime-options'
import { scanRipgrepPaths } from '../../ipc/quick-open-rg-path-scan'
import { bundledRipgrepUnavailableError } from '../../ripgrep/bundled-ripgrep-path'
import { assertBundledRipgrepRootDistroRunning } from '../../ripgrep/bundled-ripgrep-wsl-distro-gate'

export type QuickOpenFilePathSearchResult = {
  paths: string[]
  totalCount: number
  truncated: boolean
}

/** Matches like the Explorer's own folder check: any NFC/NFD spelling, and any case on a Windows root. */
function createScopeMatcher(rootPath: string, scopePath: string): (relPath: string) => boolean {
  const rootPrefix = `${rootPath.replace(/\/+$/, '')}/`
  const isInside = createNormalizedPathInsideOrEqualMatcher(rootPrefix + scopePath)
  return (relPath) => isInside(normalizeRuntimePathForComparison(rootPrefix + relPath))
}

export async function searchQuickOpenFilePaths(
  rootPath: string,
  store: RuntimeStore,
  args: {
    includeIgnored?: boolean
    followSymlinks?: boolean
    query: string
    limit: number
    excludePaths?: string[]
    scopePath?: string
    signal?: AbortSignal
    /** Defaults to `quick-open` so the runtime RPC path keeps its ranking behavior. */
    mode?: PathSearchMode
    /**
     * Defaults to true (the full listing's scope, gitignored files included). False restricts
     * the scan to the Contents-tab scope and skips the usually much larger ignored tree.
     */
    includeIgnoredFiles?: boolean
    includeDotfiles?: boolean
    onQueryMetrics?: (
      metrics: Pick<
        WorkspacePathSearchQueryMetrics,
        'pathsConsidered' | 'candidates' | 'verifications'
      > & { queryGenerationDurationMs: number; queryPathsDurationMs: number }
    ) => void
  }
): Promise<QuickOpenFilePathSearchResult> {
  if (args.limit <= 0 || !args.query.trim() || isQuickOpenQueryTooLarge(args.query)) {
    return { paths: [], totalCount: 0, truncated: false }
  }
  await assertBundledRipgrepRootDistroRunning(rootPath, store, {
    followSymlinks: args.followSymlinks
  })
  const authorizedRootPath = await resolveAuthorizedPath(rootPath, store)
  const localGitOptions = getLocalGitOptionsForRegisteredWorktree(
    store,
    rootPath,
    authorizedRootPath
  )
  const { wslDistro, wslDistroForOutput } = resolveBundledRipgrepWslRouting(
    authorizedRootPath,
    localGitOptions.wslDistro,
    { followSymlinks: args.followSymlinks }
  )

  // Upstream's union: the workspace spelling and the canonical root can differ on macOS symlinked roots.
  const excludePathPrefixes = [
    ...new Set([
      ...buildExcludePathPrefixes(rootPath, args.excludePaths),
      ...buildExcludePathPrefixes(authorizedRootPath, args.excludePaths)
    ])
  ]
  const { primary, ignoredPass } = buildRgArgsForQuickOpen({
    searchRoot: '.',
    followSymlinks: args.followSymlinks,
    excludePathPrefixes,
    forceSlashSeparator: sep === '\\',
    isFolderProject: isFolderProjectRoot(store, rootPath, authorizedRootPath)
  })
  const isInScope = args.scopePath ? createScopeMatcher(rootPath, args.scopePath) : undefined
  // Both option spellings select the pass: the runtime RPC sends `includeIgnored` (upstream), the
  // fingerprinted name-filter request sends `includeIgnoredFiles` (fork).
  const passArgs =
    args.includeIgnoredFiles === false || args.includeIgnored === false ? primary : ignoredPass
  // Fresh ranker per attempt so a retry cannot double-count paths from the aborted scan.
  const scanOnce = async (): Promise<QuickOpenFilePathSearchResult> => {
    const generationStartedAt = performance.now()
    const matcher = createPathSearchMatcher(args.mode, args.query, args.limit)
    const queryGenerationDurationMs = performance.now() - generationStartedAt
    let pathsConsidered = 0
    let candidates = 0
    let verifications = 0
    const queryPathsStartedAt = performance.now()
    await scanRipgrepPaths({
      args: passArgs,
      authorizedRootPath,
      excludePathPrefixes,
      localGitOptions: { wslDistro },
      onPath: (path) => {
        if (isInScope && !isInScope(path)) {
          return true
        }
        if (
          args.mode === 'name-filter' &&
          args.includeDotfiles === false &&
          hasDotfileAncestry(path)
        ) {
          return true
        }
        pathsConsidered += 1
        candidates += 1
        verifications += 1
        matcher.consider(path)
        return true
      },
      signal: args.signal,
      wslDistroForOutput
    })
    const queryPathsDurationMs = performance.now() - queryPathsStartedAt
    const result = matcher.result()
    args.onQueryMetrics?.({
      pathsConsidered,
      candidates,
      verifications,
      queryGenerationDurationMs,
      queryPathsDurationMs
    })
    return { ...result, truncated: result.totalCount > args.limit }
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await scanOnce()
    } catch (error) {
      if (error instanceof RipgrepUnavailableError) {
        throw bundledRipgrepUnavailableError()
      }
      // Superseding aborts still owe cancellation after a scan rejection.
      if (args.signal?.aborted) {
        throw fileListingCancellationError(args.signal)
      }
      // Retry transient fork/exec pressure so Quick Open need not wait for another query.
      if (!(error instanceof RipgrepLaunchFailureError) || attempt > 0) {
        throw error
      }
    }
  }
  throw new Error('unreachable Quick Open retry state')
}

// Why: one ripgrep pass covers both matchers — every line is counted, only the page is kept.
function createPathSearchMatcher(
  mode: PathSearchMode | undefined,
  query: string,
  limit: number
): PathSearchMatcher {
  return mode === 'name-filter'
    ? new NameFilterPathMatcher(query, limit)
    : new QuickOpenPathRanker(query, limit)
}

export type QuickOpenPathCollection = {
  paths: string[]
  authorizedRootPath: string
  /** True when the walk hit `maxPaths`; the caller must not treat `paths` as complete. */
  budgetExceeded: boolean
}

/**
 * One ripgrep pass over the workspace with no matcher, for the host-side path inventory.
 * `included` respects `.gitignore` (the Contents-tab scope); `all` is the `--no-ignore-vcs`
 * superset the listing uses when it is showing gitignored files.
 */
export async function collectQuickOpenPaths(
  rootPath: string,
  store: Store,
  args: {
    pass: 'included' | 'all'
    excludePaths?: string[]
    signal?: AbortSignal
    maxPaths?: number
  }
): Promise<QuickOpenPathCollection> {
  const authorizedRootPath = await resolveAuthorizedPath(rootPath, store)
  const localGitOptions = getLocalGitOptionsForRegisteredWorktree(
    store,
    rootPath,
    authorizedRootPath
  )
  const { wslDistro, wslDistroForOutput } = resolveBundledRipgrepWslRouting(
    authorizedRootPath,
    localGitOptions.wslDistro
  )
  const excludePathPrefixes = buildExcludePathPrefixes(authorizedRootPath, args.excludePaths)
  const { primary, ignoredPass } = buildRgArgsForQuickOpen({
    searchRoot: '.',
    excludePathPrefixes,
    forceSlashSeparator: sep === '\\',
    isFolderProject: isFolderProjectRoot(store, rootPath, authorizedRootPath)
  })
  const maxPaths = args.maxPaths ?? Number.POSITIVE_INFINITY
  const paths: string[] = []
  let budgetExceeded = false
  await scanRipgrepPaths({
    args: args.pass === 'included' ? primary : ignoredPass,
    authorizedRootPath,
    excludePathPrefixes,
    localGitOptions: { wslDistro },
    onPath: (path) => {
      if (paths.length >= maxPaths) {
        budgetExceeded = true
        return false
      }
      paths.push(path)
      return true
    },
    signal: args.signal,
    wslDistroForOutput
  })
  return { paths, authorizedRootPath, budgetExceeded }
}

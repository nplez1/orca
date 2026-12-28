// @vitest-environment happy-dom
import { act, cleanup, renderHook } from '@testing-library/react'
import { useRef, useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { GitHubWorkItem } from '../../../../../shared/github/work-items/work-item-types'
import type { Repo } from '../../../../../shared/repository/repo-types'
import { useAppStore } from '@/store'
import type { AppState } from '@/store/types'
import type { GitHubPageLoadError } from './listing/use-task-page-github-list-state'
import { useTaskPageGitHubSearchPagination } from './listing/use-task-page-github-search-pagination'

const repo: Repo = {
  id: 'repo-1',
  path: '/repo',
  displayName: 'Repo',
  badgeColor: '',
  addedAt: 1,
  executionHostId: 'local'
}

function issue(number: number): GitHubWorkItem {
  return {
    id: `issue-${number}`,
    repoId: repo.id,
    number,
    type: 'issue',
    title: `Issue ${number}`,
    state: 'open',
    url: `https://github.com/acme/widgets/issues/${number}`,
    labels: [],
    author: null,
    updatedAt: '2026-11-04'
  }
}

type PaginationInput = Parameters<typeof useTaskPageGitHubSearchPagination>[0]
type FetchNextPage = AppState['fetchWorkItemsNextPage']

function harness(fetchWorkItemsNextPage: FetchNextPage) {
  useAppStore.setState({ fetchWorkItemsNextPage, setTaskResumeState: vi.fn() })
  return renderHook(() => {
    const [pages, setPages] = useState<(GitHubWorkItem[] | null)[]>([[issue(1)]])
    const [currentPage, setCurrentPage] = useState(0)
    const [paginationLoading, setPaginationLoading] = useState(false)
    const [loadingTargetPage, setLoadingTargetPage] = useState<number | null>(null)
    const [paginationError, setPaginationError] = useState<GitHubPageLoadError | null>(null)
    const [countedTotalPages, setCountedTotalPages] = useState<number | null>(null)
    const [provenPageLimit, setProvenPageLimit] = useState<number | null>(null)
    const pagesRef = useRef(pages)
    const currentPageRef = useRef(currentPage)
    const paginationGenerationRef = useRef(0)
    const countedTotalPagesRef = useRef<number | null>(null)
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the hook reads only the fields listed here; later pipeline stages supply the rest, which its paging path never touches.
    const model = {
      repoScope: { selectedRepos: [repo] },
      sourceHosts: { unreachableTaskSourceHostIds: new Set<string>() },
      resumeState: { githubSearchPersistReadyRef: useRef(false), taskResumeApplied: false },
      githubSearch: {
        taskSearchInput: '',
        appliedTaskSearch: 'is:issue',
        setAppliedTaskSearch: vi.fn(),
        activeTaskPreset: null,
        setActiveTaskPreset: vi.fn()
      },
      githubPages: {
        paginationGenerationRef,
        githubPerRepoPageLimit: 36,
        githubPageSize: 36,
        setPages,
        currentPage,
        setCurrentPage,
        pagesRef,
        currentPageRef,
        paginationLoading,
        setPaginationLoading,
        setLoadingTargetPage,
        setPaginationError,
        setCountedTotalPages,
        setProvenPageLimit,
        countedTotalPagesRef
      },
      githubLoad: { setTasksFiltering: vi.fn() },
      githubMutations: { activeGithubTaskKind: 'issues' }
    } as unknown as PaginationInput
    const withPagination = useTaskPageGitHubSearchPagination(model)
    return {
      model: withPagination,
      pages,
      currentPage,
      paginationLoading,
      loadingTargetPage,
      paginationError,
      paginationGenerationRef,
      countedTotalPages,
      provenPageLimit
    }
  })
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('useTaskPageGitHubSearchPagination', () => {
  it('reports a rejected next-page read with the reason and the page it failed on', async () => {
    const fetchWorkItemsNextPage = vi.fn<FetchNextPage>(async () => {
      throw new Error(
        "Error invoking remote method 'gh:list-work-items': Error: getaddrinfo ENOTFOUND api.github.com"
      )
    })
    const { result } = harness(fetchWorkItemsNextPage)

    await act(async () => {
      await result.current.model.handleLoadNextPage()
    })

    expect(result.current.paginationError?.page).toBe(1)
    expect(result.current.paginationError?.message).toContain('page 2')
    expect(result.current.paginationError?.message).toContain(
      'getaddrinfo ENOTFOUND api.github.com'
    )
    // The rows already shown stay put, and the spinner clears so the page is clickable again.
    expect(result.current.pages).toEqual([[issue(1)]])
    expect(result.current.paginationLoading).toBe(false)
    expect(result.current.loadingTargetPage).toBeNull()
  })

  it('loads the same page when the retry is made after recovery', async () => {
    const fetchWorkItemsNextPage = vi
      .fn<FetchNextPage>()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ items: [issue(2)], failedCount: 0, errorTypes: [] })
    const { result } = harness(fetchWorkItemsNextPage)

    await act(async () => {
      await result.current.model.handleLoadNextPage()
    })
    const failedPage = result.current.paginationError?.page
    expect(failedPage).toBe(1)

    await act(async () => {
      await result.current.model.handleLoadNextPage(failedPage)
    })

    expect(result.current.paginationError).toBeNull()
    expect(result.current.currentPage).toBe(1)
    expect(result.current.pages[1]).toEqual([issue(2)])
  })

  it('reports a page the store answered with a per-repo failure, which never throws', async () => {
    // The store folds a repo's network or IPC failure into failedCount and returns no items, so an
    // outage reaches this empty-page path rather than the rejection above.
    const fetchWorkItemsNextPage = vi
      .fn<FetchNextPage>()
      .mockResolvedValueOnce({ items: [], failedCount: 1, errorTypes: [] })
    const { result } = harness(fetchWorkItemsNextPage)

    await act(async () => {
      await result.current.model.handleLoadNextPage()
    })

    expect(result.current.paginationError).toEqual({
      page: 1,
      message: 'Page 2 could not be loaded from GitHub.'
    })
    expect(result.current.paginationLoading).toBe(false)
  })

  it('stays quiet about a failure the list has already moved past', async () => {
    let rejectPage: (error: Error) => void = () => {}
    const fetchWorkItemsNextPage = vi.fn<FetchNextPage>(
      () =>
        new Promise<Awaited<ReturnType<FetchNextPage>>>((_resolve, reject) => {
          rejectPage = reject
        })
    )
    const { result } = harness(fetchWorkItemsNextPage)

    await act(async () => {
      const pending = result.current.model.handleLoadNextPage()
      result.current.paginationGenerationRef.current += 1
      rejectPage(new Error('offline'))
      await pending
    })

    expect(result.current.paginationError).toBeNull()
  })
})

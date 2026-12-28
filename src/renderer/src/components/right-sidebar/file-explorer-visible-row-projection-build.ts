import { useState } from 'react'
import { isDotfileRelativePath } from './file-explorer/tree/file-explorer-entries'
import type { DirCache, TreeNode } from '@/lib/files/explorer/file-explorer-types'
import {
  createFileExplorerRowProjectionFromParts,
  type VisibleExplorerRow,
  type FileExplorerRowProjection
} from './file-explorer/tree/file-explorer-row-projection'
import { isPathIgnored } from '../../../../shared/git/status/git-path-decoration'
import {
  createNameFilteredFileExplorerProjection,
  type FileExplorerNameFilterProjectionSource
} from './file-explorer/tree/file-explorer-name-filter-projection'

export type VisibleFileExplorerRowProjectionOptions = {
  compactFolders?: boolean
  editingPath?: string
  ignoredSet: Set<string>
  nameFilter?: FileExplorerNameFilterProjectionSource | null
  nameFilterCollapsedPaths?: ReadonlySet<string> | null
  showDotfiles: boolean
  showGitIgnoredFiles: boolean
}

export type VisibleFileExplorerRowProjectionInput = {
  dirCache: Record<string, DirCache>
  expanded: Set<string>
  worktreePath: string | null
  displayRootPath?: string | null
}

const MAX_COMPACT_FOLDERS = 3
const MAX_COMPACT_NAME_LENGTH = 18

const childrenWithoutNodeModules = new WeakMap<TreeNode[], TreeNode[]>()

// Git cannot answer for folder workspaces or submodules. Only inspect listings we visit.
function listedChildren(children: TreeNode[], showGitIgnoredFiles: boolean): TreeNode[] {
  if (showGitIgnoredFiles) {
    return children
  }
  const cached = childrenWithoutNodeModules.get(children)
  if (cached) {
    return cached
  }
  const filtered = children.filter((row) => row.name !== 'node_modules')
  const visible = filtered.length === children.length ? children : filtered
  childrenWithoutNodeModules.set(children, visible)
  return visible
}

/** Collects worktree-relative paths beneath the displayed root, respecting expanded folders and dotfile visibility. */
export function getFileExplorerIgnoredQueryRelativePaths(
  input: VisibleFileExplorerRowProjectionInput,
  showDotfiles: boolean,
  showGitIgnoredFiles = true
): string[] {
  const { dirCache, expanded, worktreePath, displayRootPath = worktreePath } = input
  if (!worktreePath) {
    return []
  }

  const relativePaths: string[] = []
  const visitChildren = (parentPath: string): void => {
    const cached = dirCache[parentPath]
    if (!cached?.children) {
      return
    }
    for (const row of listedChildren(cached.children, showGitIgnoredFiles)) {
      if (!showDotfiles && isDotfileRelativePath(row.relativePath)) {
        continue
      }
      relativePaths.push(row.relativePath)
      // Git rejects the whole batch for one path beyond a link.
      if (row.isDirectory && !row.isSymlink && expanded.has(row.path)) {
        visitChildren(row.path)
      }
    }
  }
  if (displayRootPath) {
    visitChildren(displayRootPath)
  }
  return relativePaths
}

/** Projects the displayed subtree without rebasing row paths, including when filename filtering synthesizes nodes. */
export function createVisibleFileExplorerRowProjection(
  input: VisibleFileExplorerRowProjectionInput,
  options: VisibleFileExplorerRowProjectionOptions
): FileExplorerRowProjection {
  const { dirCache, expanded, worktreePath, displayRootPath = worktreePath } = input
  const visibleFlatRows: VisibleExplorerRow[] = []
  const compactedLevels = new Map<string, number>()
  const rowsByPath = new Map<string, TreeNode>()
  if (!worktreePath) {
    return createFileExplorerRowProjectionFromParts(visibleFlatRows, rowsByPath)
  }
  if (options.nameFilter) {
    return createNameFilteredFileExplorerProjection({
      collapsedPaths: options.nameFilterCollapsedPaths ?? undefined,
      ignoredSet: options.ignoredSet,
      nameFilter: options.nameFilter,
      showDotfiles: options.showDotfiles,
      showGitIgnoredFiles: options.showGitIgnoredFiles,
      worktreePath,
      displayRootPath: displayRootPath ?? worktreePath
    })
  }

  const shouldHideRow = (row: TreeNode): boolean => {
    if (!options.showDotfiles && isDotfileRelativePath(row.relativePath)) {
      return true
    }
    return !options.showGitIgnoredFiles && isPathIgnored(options.ignoredSet, row.relativePath)
  }

  const visitChildren = (parentPath: string, levels: number): void => {
    const cached = dirCache[parentPath]
    if (!cached?.children) {
      return
    }
    for (const row of listedChildren(cached.children, options.showGitIgnoredFiles)) {
      if (shouldHideRow(row)) {
        continue
      }
      rowsByPath.set(row.path, row)
      if (!row.isDirectory) {
        visibleFlatRows.push(row)
        continue
      }

      let tail = row
      let segments: TreeNode[] | undefined
      let nameLength = row.name.length
      // Bound both the number of targets in a narrow row and work per virtual item.
      while (
        options.compactFolders &&
        expanded.has(tail.path) &&
        !tail.isSymlink &&
        tail.path !== options.editingPath &&
        (segments?.length ?? 1) < MAX_COMPACT_FOLDERS
      ) {
        const listing = dirCache[tail.path]
        if (!listing || listing.more || listing.error) {
          break
        }
        const children = listedChildren(listing.children, options.showGitIgnoredFiles)
        if (children.length !== 1) {
          break
        }
        const child = children[0]
        if (
          !child.isDirectory ||
          child.isSymlink ||
          nameLength + child.name.length > MAX_COMPACT_NAME_LENGTH ||
          child.path === options.editingPath ||
          shouldHideRow(child)
        ) {
          break
        }
        nameLength += child.name.length
        segments ??= [row]
        segments.push(child)
        rowsByPath.set(child.path, child)
        tail = child
      }

      const hidden = levels + (segments ? segments.length - 1 : 0)
      if (hidden) {
        compactedLevels.set(tail.path, hidden)
      }
      visibleFlatRows.push(segments ? { ...tail, segments } : tail)
      if (expanded.has(tail.path)) {
        visitChildren(tail.path, hidden)
      }
    }
  }
  if (displayRootPath) {
    visitChildren(displayRootPath, 0)
  }

  return createFileExplorerRowProjectionFromParts(visibleFlatRows, rowsByPath, compactedLevels)
}

function relativePathListsEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) {
    return false
  }
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) {
      return false
    }
  }
  return true
}

/**
 * Holds the array identity while its contents are unchanged.
 *
 * Why: a tree refresh commits dirCache once per read wave, and every commit
 * rebuilds this list. Each new identity would re-issue the uncancellable git
 * check-ignore over the whole visible tree — the remote round trips the wave cap
 * exists to bound.
 */
export function useContentStableRelativePaths(relativePaths: string[], enabled: boolean): string[] {
  // Why: filters need fresh identities per keystroke and must not evict the tree signature.
  // Why state adjusted during render, not a ref: React Compiler rejects render-phase ref reads,
  // and a render-phase update still commits the stable list without a second render.
  const [held, setHeld] = useState<string[] | null>(null)
  // Why publish `stable`, not `relativePaths`: `held` must hold what this hook actually
  // returned. Publishing the input instead leaves it one commit behind, so a wave of
  // content-equal arrays flips identity on every render — the churn this hook exists to stop.
  const stable =
    enabled && held && relativePathListsEqual(held, relativePaths) ? held : relativePaths
  if (stable !== held) {
    setHeld(stable)
  }
  return stable
}

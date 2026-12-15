import {
  getRuntimePathBasename,
  isRuntimePathAbsolute,
  normalizeRuntimePathForComparison,
  resolveRuntimePath
} from '../../../shared/file-access/cross-platform-path'
import { isFolderRepo } from '../../../shared/repository/repo-kind'
import {
  isProjectFolderLayout,
  resolveWorktreeLayoutMode
} from '../../../shared/worktree/paths/orca-workspace-layout'
import {
  isRuntimePathAbsoluteForRepo,
  resolveConfiguredWorktreeBasePaths
} from '../../../shared/worktree/paths/configured-worktree-base-path'
import { buildKnownOrcaWorkspaceLayouts } from '../../../shared/worktree/visibility/ownership'
import {
  resolveNestedRepoContainerName,
  resolveProjectFolderName
} from '../../ipc/worktrees/paths/worktree-logic'
import type { SessionSearchScopeCatalog } from './session-search-scope-catalog'

type ScopeRepo = SessionSearchScopeCatalog['repos'][number]

export class ScopePathSet {
  private readonly entries = new Map<string, string>()

  add(value: string | null | undefined): void {
    const trimmed = value?.trim()
    if (!trimmed || !isRuntimePathAbsolute(trimmed)) {
      return
    }
    const key = normalizeRuntimePathForComparison(trimmed)
    if (!this.entries.has(key)) {
      this.entries.set(key, trimmed)
    }
  }

  // Prefix matching makes contained paths redundant SQL ranges.
  folded(): string[] {
    const paths: string[] = []
    for (const [key, path] of this.entries) {
      if (!this.hasListedAncestor(key)) {
        paths.push(path)
      }
    }
    return paths
  }

  // Probe the path's own prefixes; comparing every pair of roots is quadratic in a large folder group.
  private hasListedAncestor(key: string): boolean {
    for (let slash = key.indexOf('/'); slash !== -1; slash = key.indexOf('/', slash + 1)) {
      if (this.entries.has(key.slice(0, slash))) {
        return true
      }
      // Filesystem and drive roots keep their slash.
      const root = key.slice(0, slash + 1)
      if (root !== key && (root === '/' || /^[a-z]:\/$/i.test(root)) && this.entries.has(root)) {
        return true
      }
    }
    return false
  }
}

/** Flat global roots belong to all projects; only repo-specific directories can narrow scope. */
export function managedWorktreeDirectories(
  repo: ScopeRepo,
  settings: SessionSearchScopeCatalog['settings']
): string[] {
  if (isFolderRepo(repo)) {
    return []
  }
  const configured = new Set(
    resolveConfiguredWorktreeBasePaths(repo).map(normalizeRuntimePathForComparison)
  )
  // Why a relative root is repo-scoped too: it resolves against this repo's own path, so it is
  // this project's folder in effect — the same rule placement applies.
  const baseIsRepoScoped = (layoutPath: string): boolean =>
    configured.has(normalizeRuntimePathForComparison(layoutPath)) ||
    !isRuntimePathAbsoluteForRepo(repo.path, settings.workspaceDir)
  const repoName = resolveNestedRepoContainerName(repo)
  const directories: string[] = []
  for (const layout of buildKnownOrcaWorkspaceLayouts(settings, repo)) {
    const layoutMode = resolveWorktreeLayoutMode(layout)
    // Why: a project folder nests the project one level below every base — including an
    // explicitly configured one — so the directory this repo owns is the container, not the
    // base. Claiming the base would widen the search to every project sharing it.
    if (isProjectFolderLayout(layoutMode)) {
      const containerName = resolveProjectFolderName(repo)
      // Why the same adoption rule placement uses: a repo-scoped base named after the project IS
      // the container, so looking in a folder below it would search the wrong directory.
      const adoptsBase =
        baseIsRepoScoped(layout.path) &&
        normalizeRuntimePathForComparison(getRuntimePathBasename(layout.path)) ===
          normalizeRuntimePathForComparison(containerName)
      directories.push(adoptsBase ? layout.path : resolveRuntimePath(layout.path, containerName))
    } else if (configured.has(normalizeRuntimePathForComparison(layout.path))) {
      directories.push(layout.path)
    } else if (layout.nestWorkspaces && repoName) {
      // fork-comment-ok: a nested checkout lives at `<base>/<project>/<branch>`, so search the project folder.
      directories.push(resolveRuntimePath(layout.path, repoName))
    }
  }
  return directories
}

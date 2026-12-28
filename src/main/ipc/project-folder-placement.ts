/**
 * The pieces that decide where a project folder is and what it is called: safe name leaves, the
 * path flavour the surrounding repo runs on, and the container root itself.
 *
 * Split out of worktree-logic so placement can grow without that module's other half — public
 * API, ids, removal diagnostics — competing for the same size budget.
 */
import { readdirSync } from 'node:fs'
import { posix, win32 } from 'node:path'
import { isWindowsAbsolutePathLike } from '../../shared/file-access/cross-platform-path'
import {
  replaceKnownEmojiWithShortcodes,
  setEmojiShortcodeDatasetLoader
} from '../../shared/text/emoji-shortcode-catalog'
import {
  isProjectFolderLayout,
  resolveWorktreeLayoutMode,
  type WorktreeLayoutMode
} from '../../shared/worktree/paths/orca-workspace-layout'
import type { Repo } from '../../shared/repository/repo-types'
import { areWorktreePathsEqual } from '../../shared/worktree-path-comparison'
import { requireEmojiShortcodeDataset } from '../workspaces/paths/deferred-emoji-shortcode-dataset'

setEmojiShortcodeDatasetLoader(requireEmojiShortcodeDataset)

export type RuntimePathOps = Pick<
  typeof posix,
  'basename' | 'dirname' | 'isAbsolute' | 'join' | 'normalize'
>

export function getRuntimePathOps(repoPath: string, workspaceDir: string): RuntimePathOps {
  return isWindowsAbsolutePathLike(repoPath) || isWindowsAbsolutePathLike(workspaceDir)
    ? win32
    : posix
}

/**
 * Sanitize a worktree name for use in branch names and directory paths.
 * Strips unsafe characters and collapses runs of special chars to a single hyphen.
 */
export function sanitizeWorktreeName(input: string): string {
  // Why: keep Unicode letters/numbers (CJK, accented Latin, etc.) so users can
  // name workspaces in their own language. Git ref-format permits non-ASCII
  // bytes, and modern filesystems handle UTF-8 paths. Only strip characters
  // git or the filesystem actually rejects.
  const sanitized = replaceKnownEmojiWithShortcodes(input)
    .trim()
    .replace(/[^\p{L}\p{N}._-]+/gu, '-')
    .replace(/-+/g, '-')
    // Why: git check-ref-format rejects any ref containing `..`, so a prompt
    // like "../../foo" that survives slugification as `..-..-foo` would
    // produce a branch name git refuses to create. Collapse runs of dots
    // to a single dot before the leading/trailing trim so internal `..`
    // sequences can't reach git.
    .replace(/\.{2,}/g, '.')
    .replace(/^[.-]+|[.-]+$/g, '')

  if (!sanitized && containsEmoji(input)) {
    return 'workspace'
  }

  if (!sanitized || sanitized === '.' || sanitized === '..') {
    throw new Error('Invalid worktree name')
  }

  return sanitized
}

function containsEmoji(input: string): boolean {
  return /[\p{Emoji_Presentation}\p{Extended_Pictographic}\p{Regional_Indicator}\u20e3]/u.test(
    input
  )
}

/**
 * The root everything downstream works from — placement, the watcher target, allowed roots,
 * root preparation, trash. In project-folder mode that is the per-project container rather
 * than the configured root, which is what makes the primary checkout and every worktree
 * siblings inside one folder.
 */
export function projectContainerRoot(
  baseRoot: string,
  repoPath: string,
  settings: {
    worktreeLayoutMode?: WorktreeLayoutMode
    projectFolderName?: string
    /** True when `baseRoot` came from this repo's own `worktreeBasePath`. */
    projectFolderBaseIsRepoScoped?: boolean
  }
): string {
  if (!isProjectFolderLayout(resolveWorktreeLayoutMode(settings))) {
    return baseRoot
  }
  const pathOps = getRuntimePathOps(repoPath, baseRoot)
  const containerName =
    settings.projectFolderName ?? pathOps.basename(repoPath).replace(/\.git$/, '')
  const container = pathOps.join(baseRoot, containerName)
  // Why a base named after the project is that project's folder — but only a repo-scoped one: the
  // global root can legitimately carry a project's name (a `~/orca` workspace root with a project
  // named `orca`), and adopting it would hand that project the shared root, putting its worktrees
  // beside every other project's folders.
  // Name comparison reuses the path comparator so it folds case where the filesystem does.
  if (
    settings.projectFolderBaseIsRepoScoped &&
    areWorktreePathsEqual(containerName, pathOps.basename(baseRoot))
  ) {
    return baseRoot
  }
  // Why the container can be the checkout itself: that is no container at all, and worktrees would
  // land inside the working tree, which git allows without complaint. Returning the base is the
  // lesser evil there. A *base* that is the checkout is a misconfiguration no layout can repair —
  // `worktreeBasePath` pointing at the checkout itself — so this keeps the previous behaviour
  // rather than pretending to solve it.
  if (areWorktreePathsEqual(container, repoPath) || areWorktreePathsEqual(baseRoot, repoPath)) {
    return baseRoot
  }
  return container
}

/**
 * Container leaf for a project folder: the repo's display name, sanitized, falling back to the
 * checkout's own folder name when the display name has nothing filesystem-safe left.
 *
 * Why the display name and not `basename(repoPath)`: once the primary checkout lives at
 * `<root>/<project>/<defaultBranch>`, the leaf is the branch, so deriving the container from
 * the path would collapse every project into one folder named `main`.
 */
export function resolveProjectFolderName(
  repo: Pick<Repo, 'path'> & { displayName?: string | null }
): string {
  const fromDisplayName = sanitizeProjectFolderName(repo.displayName)
  if (fromDisplayName) {
    return fromDisplayName
  }
  const pathOps = getRuntimePathOps(repo.path, repo.path)
  const checkoutName = pathOps.basename(repo.path).replace(/\.git$/, '')
  return sanitizeProjectFolderName(checkoutName) ?? 'project'
}

/**
 * Container leaf for a `repo-nested` project: the folder holding the primary checkout once that
 * checkout has been nested inside its project folder, otherwise the checkout's own folder.
 *
 * Why not always the checkout's folder: clone and create now put the primary checkout at
 * `<root>/<project>/<defaultBranch>`, so its leaf is a branch name and every nested project would
 * share one container named after that branch instead of one container per project.
 *
 * Why the parent has to be named after the project: a workspace root is often the user's code root
 * (`~/code`), so `~/code/<org>/<repo>` is an ordinary import and not a nested checkout. Treating any
 * parent folder as the container would move that repo's worktrees into its org folder and make two
 * repos in one org collide on the same worktree name.
 */
export function resolveNestedRepoContainerName(
  repo: Pick<Repo, 'path'> & { displayName?: string | null }
): string {
  const pathOps = getRuntimePathOps(repo.path, repo.path)
  const checkoutLeaf = pathOps.basename(repo.path).replace(/\.git$/, '')
  const containerLeaf = pathOps.basename(pathOps.dirname(repo.path))
  // Why the name and not the depth: the project name is what the clone or create wrote as the
  // container, and it is also the only signal that survives a destination outside the root.
  return containerLeaf && areWorktreePathsEqual(containerLeaf, resolveProjectFolderName(repo))
    ? containerLeaf
    : checkoutLeaf
}

/**
 * Spelling of the directory already living under `parentDir` that `name` refers to.
 *
 * Why: on a case-insensitive volume `git worktree add <root>/Orca/x` and the checkout's own
 * `git rev-parse --show-toplevel` (`<root>/orca/x`) spell one folder two ways. Worktree ids are
 * that path string, so the divergence splits one workspace into two records: the create's
 * metadata (display name, linked task, tabs) lands on the id the sidebar never lists, and the
 * row it does list shows the branch with no links and no agent. Reusing the on-disk leaf keeps
 * create and listing on one id.
 */
export function adoptExistingDirectoryName(parentDir: string, name: string): string {
  if (!name) {
    return name
  }
  // A repo-relative base resolves against this process's cwd, which is not the folder it names, and
  // a WSL/SSH base is not on this filesystem at all — reading either would mean the wrong folder or
  // a stopped distro booted by the sweep.
  if (!isLocalAbsoluteDirectory(parentDir)) {
    return name
  }
  try {
    const folders = readdirSync(parentDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
      .map((entry) => entry.name)
    return chooseExistingDirectoryName(folders, name)
  } catch {
    // Missing, unreadable, or not a local filesystem: the requested spelling is the only one left.
  }
  return name
}

/**
 * The spelling to use for `name` among `folderNames`.
 *
 * An exact match wins, and a folded pair that is not exact is ambiguous — two such entries mean the
 * filesystem is case-sensitive, where they are two folders and guessing one would move every
 * existing worktree's container out from under it.
 */
export function chooseExistingDirectoryName(folderNames: Iterable<string>, name: string): string {
  if (!name) {
    return name
  }
  const folded = name.toLowerCase()
  let foldedMatch: string | null = null
  let foldedMatches = 0
  for (const folderName of folderNames) {
    if (folderName === name) {
      return name
    }
    if (folderName.toLowerCase() !== folded) {
      continue
    }
    foldedMatch = folderName
    foldedMatches += 1
  }
  return foldedMatches === 1 && foldedMatch ? foldedMatch : name
}

/** `\\\\wsl.localhost\\…`, `//wsl.localhost/…` and `\\\\server\\share` are other filesystems' folders. */
function isLocalAbsoluteDirectory(targetPath: string): boolean {
  // Both separators: this repo stores normalized forward-slash forms of UNC paths too.
  return isWindowsAbsolutePathLike(targetPath)
    ? !/^[\\/]{2}/.test(targetPath)
    : posix.isAbsolute(targetPath)
}

function sanitizeProjectFolderName(value: string | null | undefined): string | null {
  const trimmed = value?.trim()
  if (!trimmed) {
    return null
  }
  try {
    return sanitizeWorktreeName(trimmed)
  } catch {
    // Why: an unusable display name must not fail placement — the caller falls back.
    return null
  }
}

import { normalizeRelativePath } from '../../../../shared/file-access/cross-platform-path'
import { createFileNameFilterMatcher } from '../../../../shared/file-listing/file-name-filter-tokens'
import { isDotfileRelativePath } from './file-explorer/tree/file-explorer-entries'
import { isPathIgnored } from '../../../../shared/git/status/git-path-decoration'
import type { FileExplorerNameFilterProjectionSource } from './file-explorer-name-filter-policy'

export type AcceptedNameFilterPath = {
  relativePath: string
}

export function getAcceptedNameFilterPath(args: {
  rawRelativePath: string
  nameFilter: FileExplorerNameFilterProjectionSource
  nameFilterTokens: readonly string[]
  hostAppliedScope: boolean
  ignoredSet: Set<string>
  showDotfiles: boolean
  showGitIgnoredFiles: boolean
  /** Decides separator semantics: on a POSIX root a backslash is a literal, not a directory. */
  rootPath: string
}): AcceptedNameFilterPath | null {
  if (!args.rawRelativePath) {
    return null
  }
  // Why only for a host-applied scope: such a host promises workspace-relative paths, so an
  // absolute prefix is a boundary escape. On the local path those same characters can be a
  // literal filename (a POSIX name may contain a backslash), so the root's syntax decides there.
  if (
    args.hostAppliedScope &&
    (args.rawRelativePath.startsWith('/') ||
      args.rawRelativePath.startsWith('\\') ||
      /^[A-Za-z]:/.test(args.rawRelativePath))
  ) {
    return null
  }
  const requiresNormalization =
    args.rawRelativePath.includes('\\') || args.rawRelativePath.includes('//')
  const relativePath = requiresNormalization
    ? normalizeRelativePath(args.rawRelativePath, args.rootPath)
    : args.rawRelativePath
  if (!isSafeNormalizedRelativePath(relativePath)) {
    return null
  }
  if (
    !args.hostAppliedScope &&
    !args.showDotfiles &&
    isDotfileRelativePath(relativePath, args.rootPath)
  ) {
    return null
  }
  if (
    !args.hostAppliedScope &&
    !args.showGitIgnoredFiles &&
    isPathIgnored(args.ignoredSet, relativePath)
  ) {
    return null
  }
  return !args.hostAppliedScope &&
    !createFileNameFilterMatcher(args.nameFilterTokens).matches(relativePath.toLowerCase())
    ? null
    : { relativePath }
}

function isSafeNormalizedRelativePath(relativePath: string): boolean {
  let segmentStart = 0
  for (let index = 0; index <= relativePath.length; index += 1) {
    if (index < relativePath.length && relativePath.charCodeAt(index) !== 47) {
      continue
    }
    const segmentLength = index - segmentStart
    if (
      segmentLength === 0 ||
      (segmentLength === 1 && relativePath.charCodeAt(segmentStart) === 46) ||
      (segmentLength === 2 &&
        relativePath.charCodeAt(segmentStart) === 46 &&
        relativePath.charCodeAt(segmentStart + 1) === 46)
    ) {
      return false
    }
    segmentStart = index + 1
  }
  return relativePath.length > 0
}

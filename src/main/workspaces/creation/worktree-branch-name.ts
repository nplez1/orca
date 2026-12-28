import {
  assertBranchPrefixValid,
  getBranchPrefixIssue,
  normalizeBranchPrefix,
  selectBranchPrefixInput
} from '#shared/git/branches/branch-prefix'

/** Expose a normalized prefix so callers avoid double-prefixing and invalid slash combinations. */
export function getConfiguredBranchPrefix(
  settings: Parameters<typeof selectBranchPrefixInput>[0],
  gitUsername: string | null
): string | null {
  const raw = selectBranchPrefixInput(settings, gitUsername)
  return raw ? normalizeBranchPrefix(raw) || null : null
}

/** git rejects a `.lock` ref suffix, and `foo.LOCK` shares a loose-ref filename with `foo`'s lock on a case-insensitive filesystem. Folders keep the name. */
function toRefLeaf(leaf: string): string {
  return leaf.replace(/\.lock$/i, '-lock')
}

export function computeBranchName(
  sanitizedName: string,
  settings: Parameters<typeof selectBranchPrefixInput>[0],
  gitUsername: string | null
): string {
  const prefix = getConfiguredBranchPrefix(settings, gitUsername)
  const leaf = toRefLeaf(sanitizedName)
  return prefix ? `${prefix}/${leaf}` : leaf
}

/** Validate prefix settings early so creation errors identify configuration rather than opaque Git failures. */
export function computeValidatedBranchName(
  sanitizedWorktreeName: string,
  settings: Parameters<typeof selectBranchPrefixInput>[0],
  gitUsername: string | null,
  gitPlatform: NodeJS.Platform
): string {
  // Git rejects a ref component ending in .lock; only the branch is rewritten so the folder keeps its name.
  const sanitizedName = sanitizedWorktreeName
    .split('/')
    .map((segment) => segment.replace(/-?\.lock$/, '-lock'))
    .join('/')
  const prefix = getConfiguredBranchPrefix(settings, gitUsername)
  const leaf = toRefLeaf(sanitizedName)
  if (prefix === null) {
    return leaf
  }
  if (getBranchPrefixIssue(prefix, gitPlatform) !== null) {
    // Git username lookup can return error payloads; skip invalid derived prefixes but reject custom ones.
    if (settings.branchPrefix === 'git-username') {
      return leaf
    }
    assertBranchPrefixValid(prefix, gitPlatform)
  }
  return `${prefix}/${leaf}`
}

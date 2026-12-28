/* eslint-disable max-lines -- Why: upstream-owned and at its budget; the fork's 21-code-line delta rides inside it, and splitting costs a permanent sync hunk. */
import type { Repo } from '../../../../shared/repository/repo-types'
import type { WorktreeLayoutMode } from '../../../../shared/worktree/paths/orca-workspace-layout'
import { withStoredBranchPrefixCase } from '../../../workspaces/creation/stored-branch-prefix'
import { WorktreeCreateCollisionError } from '../../../../shared/new-workspace/worktree-create-collision'
import { getLocalGitHubPrForBranch } from '../../../github/client/lookup/local-worktree-branch-pr'
import {
  computeWorktreePath,
  ensurePathWithinWorkspace,
  getWorktreeNameGitPlatform,
  sanitizeWorktreeName,
  sanitizeWorktreeBranchName,
  type getWorktreePathSettings
} from '../../../workspaces/paths/worktree-logic'
import { resolveWorktreeCreateDisplayNameRequest } from '../../../workspaces/creation/worktree-display-name'
import { exactNameTakenError } from '../../../workspaces/creation/worktree-create-exact-name'
import {
  getBranchNameOverrideCandidate,
  getGeneratedWorktreeCreateCandidate,
  getSuffixAfterHighestTakenBranch,
  getWorktreeCreateCandidate,
  WORKTREE_CREATE_MAX_SUFFIX_ATTEMPTS
} from '../../../workspaces/creation/worktree-create-candidates'
import { isGeneratedWorktreeCreateName } from '../../../../shared/new-workspace/worktree-create-retry-policy'
import { createRetiredNameLookup } from '../../../../shared/worktree/naming/retired-name-registry'
import { getRetiredNameRegistryForRepo } from '../../../workspaces/removal/retirement/worktree-name-retirement'
import type {
  RuntimeManagedWorktreeCreateArgs,
  RuntimeLocalWorktreeCreateCandidate
} from './runtime-managed-worktree-create-types'
import {
  getSelectedReviewBranch,
  isAllowedPushTargetRemoteConflict,
  isMatchingSelectedGitHubPr
} from '../../../workspaces/creation/selected-review-branch'
import {
  getSelectedHostedReviewForBranch,
  resolveCandidateBranchConflict,
  resolveCreateBranchName
} from '../../../workspaces/creation/worktree-create-branch'
import { runtimePathExists } from '../catalog/runtime-worktree-filesystem'
import { assertNoPendingWorktreeRemovalConflict } from '../../../workspaces/removal/worktree-removal-table'
import { isWorktreePathReserved } from '../../../workspaces/creation/reserved-worktree-path'
import type { WorktreeCreatePathClaim } from '../../../workspaces/creation/worktree-create-in-flight'
import type { RuntimeStore } from '../../construction/runtime-store-contract'
import type { HostedReviewExecutionOptions } from '../../../source-control/hosted-review-git-options'
import { getLocalProjectGhExecOptions } from '../../../workspaces/execution-host/project-runtime-git-options'
import type { RemoteTrackingBase } from '../../repositories/runtime-remote-fetch-controller'
import { resolveLegacyRemoteBranch } from './runtime-local-worktree-create-legacy-branch'
import { resolveExplicitReuseBranch } from './runtime-local-worktree-create-explicit-reuse'

export async function resolveRuntimeLocalWorktreeCreateCandidate(args: {
  request: RuntimeManagedWorktreeCreateArgs
  repo: Repo
  /** Branch naming plus the placement keys the retired-name registry probes with. */
  settings: {
    nestWorkspaces: boolean
    workspaceDir: string
    worktreeLayoutMode?: WorktreeLayoutMode
    branchPrefix: string
    branchPrefixCustom?: string
  }
  worktreePathSettings: ReturnType<typeof getWorktreePathSettings>
  workspaceRoot: string
  username: string
  hasGitCompanion?: boolean
  store?: RuntimeStore
  baseBranch: string
  remoteTrackingBase?: RemoteTrackingBase | null
  localWorktreeGitOptions: { wslDistro?: string }
  hostedReviewExecutionContext?: HostedReviewExecutionOptions
  pathClaim: WorktreeCreatePathClaim
}): Promise<RuntimeLocalWorktreeCreateCandidate> {
  if (args.request.exactBranchName && !args.request.branchNameOverride) {
    // Why: "keep this branch" only means something with a branch to keep; refuse rather than
    // invent one from the worktree name.
    throw new Error('An exact-branch create needs the branch it must keep.')
  }
  const gitPlatform = getWorktreeNameGitPlatform(args.repo.path, args.localWorktreeGitOptions)
  const sanitizedName = sanitizeWorktreeName(args.request.name, gitPlatform)
  const branchSafeName = sanitizeWorktreeBranchName(args.request.name, gitPlatform)
  // Why: the branch→PR probes are gh calls; run them as the repo's pinned account, not the
  // ambient login the caller may not have threaded through.
  const ghLookupOptions =
    args.hostedReviewExecutionContext?.localGitExecOptions ??
    (args.store
      ? getLocalProjectGhExecOptions(args.store, args.repo)
      : args.localWorktreeGitOptions)
  const branchSettings =
    args.request.branchNameOverride || args.hasGitCompanion
      ? args.settings
      : await withStoredBranchPrefixCase(
          args.repo.path,
          args.localWorktreeGitOptions,
          args.settings,
          args.username
        )
  const nameBranch = (override: string | undefined, leaf: string, prefix: typeof args.settings) =>
    resolveCreateBranchName(
      args.repo.path,
      override,
      leaf,
      prefix,
      args.username,
      args.localWorktreeGitOptions
    )
  let effectiveRequestedName = args.request.name
  let effectiveSanitizedName = sanitizedName
  let branchName = ''
  let checkoutExistingBranch = false
  let selectedExistingLocalBranchName: string | null = null
  let branchConflictKind: 'local' | 'remote' | null = null
  let worktreePath = ''
  let worktreePathResolved = false
  const shouldRetireGeneratedName =
    args.request.nameWasGenerated === true && isGeneratedWorktreeCreateName(sanitizedName)
  const exactName = args.request.branchIntent === 'create-exact'
  const retiredNameRegistry =
    shouldRetireGeneratedName && args.store
      ? await getRetiredNameRegistryForRepo(
          args.store,
          args.repo,
          args.store.getRepos(),
          args.settings
        )
      : null
  const isRetiredName = retiredNameRegistry ? createRetiredNameLookup(retiredNameRegistry) : null
  if (args.request.nameWasGenerated !== true || args.request.branchNameOverride) {
    assertNoPendingWorktreeRemovalConflict(args.repo.path, {
      worktreePath:
        args.request.nameWasGenerated === true
          ? undefined
          : ensurePathWithinWorkspace(
              computeWorktreePath(sanitizedName, args.repo.path, args.worktreePathSettings),
              args.workspaceRoot
            ),
      branch:
        args.request.branchNameOverride ||
        (await nameBranch(undefined, branchSafeName, branchSettings))
    })
  }
  let selectedReuseBranchName = await resolveLegacyRemoteBranch({ ...args, sanitizedName })
  if (selectedReuseBranchName) {
    branchName = selectedReuseBranchName
  }
  const explicitReuse = await resolveExplicitReuseBranch({ ...args, sanitizedName })
  if (explicitReuse) {
    branchName = explicitReuse.branchName
    checkoutExistingBranch = explicitReuse.checkoutExistingBranch
    selectedReuseBranchName = branchName
  }
  const pathIsAvailable = async (): Promise<boolean> => {
    worktreePath = ensurePathWithinWorkspace(
      computeWorktreePath(effectiveSanitizedName, args.repo.path, args.worktreePathSettings),
      args.workspaceRoot
    )
    // Orca owns the path until background removal settles, and while it is archived.
    return (
      !isWorktreePathReserved(args.store, args.repo, worktreePath) &&
      !(await runtimePathExists(worktreePath)) &&
      args.pathClaim.claim(worktreePath)
    )
  }
  const maxAttempts =
    shouldRetireGeneratedName || selectedReuseBranchName || args.request.branchNameOverride
      ? WORKTREE_CREATE_MAX_SUFFIX_ATTEMPTS
      : WORKTREE_CREATE_MAX_SUFFIX_ATTEMPTS * 2
  for (let suffix = 1, attempts = 0; attempts < maxAttempts; suffix += 1) {
    if (exactName && suffix > 1) {
      throw exactNameTakenError(args.request.name)
    }
    if (attempts === WORKTREE_CREATE_MAX_SUFFIX_ATTEMPTS) {
      suffix = await getSuffixAfterHighestTakenBranch(
        args.repo.path,
        branchName,
        suffix - 1,
        args.localWorktreeGitOptions
      )
    }
    effectiveSanitizedName = shouldRetireGeneratedName
      ? getGeneratedWorktreeCreateCandidate(
          sanitizedName,
          suffix,
          retiredNameRegistry?.exhaustedTiers
        )
      : getWorktreeCreateCandidate(sanitizedName, suffix)
    effectiveRequestedName = shouldRetireGeneratedName
      ? effectiveSanitizedName
      : args.request.name.trim()
        ? getWorktreeCreateCandidate(args.request.name, suffix)
        : effectiveSanitizedName
    if (isRetiredName?.(effectiveSanitizedName)) {
      continue
    }
    attempts += 1
    if (selectedReuseBranchName) {
      if (await pathIsAvailable()) {
        worktreePathResolved = true
        break
      }
      continue
    }
    const branchOverride =
      selectedExistingLocalBranchName ??
      getBranchNameOverrideCandidate(
        args.request.branchNameOverride,
        // Why: an exact branch keeps its name; only the worktree directory may take the suffix.
        args.request.exactBranchName ? 1 : suffix
      )
    const branchLeaf = shouldRetireGeneratedName
      ? effectiveSanitizedName
      : getWorktreeCreateCandidate(branchSafeName, suffix)
    branchName = await nameBranch(branchOverride, branchLeaf, branchSettings)
    const resolvedBranch = await resolveCandidateBranchConflict({
      repoPath: args.repo.path,
      branchName,
      configuredBranchName:
        branchSettings === args.settings
          ? branchName
          : await nameBranch(branchOverride, branchLeaf, args.settings),
      baseBranch: args.baseBranch,
      exactName,
      preferExistingBranch: Boolean(
        args.request.branchNameOverride || selectedExistingLocalBranchName
      ),
      allowImplicitReuse: args.request.branchIntent !== 'create-new' && !exactName,
      gitOptions: args.localWorktreeGitOptions
    })
    branchName = resolvedBranch.branchName
    branchConflictKind = resolvedBranch.conflict
    checkoutExistingBranch = resolvedBranch.checkoutExistingBranch
    if (checkoutExistingBranch && !selectedExistingLocalBranchName) {
      selectedExistingLocalBranchName = branchName
    }
    // A selected review may adopt its remote branch, but exact mode only creates a new one.
    const allowedPushTargetRemoteConflict =
      !exactName &&
      branchConflictKind &&
      isAllowedPushTargetRemoteConflict(branchConflictKind, branchName, args.request)
    let selectedReviewConflictMatched = false
    if (branchConflictKind) {
      if (allowedPushTargetRemoteConflict) {
        let existingPR: Awaited<ReturnType<typeof getLocalGitHubPrForBranch>> | null = null
        const selectedReview = getSelectedReviewBranch(args.request)
        if (selectedReview?.provider === 'github') {
          try {
            existingPR = await getLocalGitHubPrForBranch(
              args.repo.path,
              branchName,
              ghLookupOptions,
              {
                number: selectedReview.number,
                request: args.request,
                preference: args.repo.issueSourcePreference
              }
            )
          } catch {}
          if (isMatchingSelectedGitHubPr(existingPR, args.request, branchName)) {
            branchConflictKind = null
            selectedReviewConflictMatched = true
          }
        } else if (selectedReview) {
          const review = await getSelectedHostedReviewForBranch(
            args.repo,
            branchName,
            args.request,
            args.hostedReviewExecutionContext ?? {}
          ).catch(() => null)
          if (review?.matchesSelected) {
            branchConflictKind = null
            selectedReviewConflictMatched = true
          }
        }
      }
      if (branchConflictKind) {
        if (args.request.exactBranchName) {
          // Why: a copied workspace must land on its own branch; Orca's retry would otherwise
          // publish the wrong branch under a suffixed name.
          throw new WorktreeCreateCollisionError(
            `Branch "${branchName}" already exists ${branchConflictKind === 'local' ? 'locally' : 'on a remote'}, and this workspace keeps its branch name.`
          )
        }
        continue
      }
    }
    if (
      !checkoutExistingBranch &&
      !selectedReviewConflictMatched &&
      !args.request.exactBranchName
    ) {
      let existingPR: Awaited<ReturnType<typeof getLocalGitHubPrForBranch>> | null = null
      try {
        existingPR = await getLocalGitHubPrForBranch(args.repo.path, branchName, ghLookupOptions)
      } catch {}
      if (existingPR && !isMatchingSelectedGitHubPr(existingPR, args.request, branchName)) {
        continue
      }
    }
    if (await pathIsAvailable()) {
      worktreePathResolved = true
      break
    }
  }
  if (!worktreePathResolved) {
    if (branchConflictKind) {
      throw new WorktreeCreateCollisionError(
        `Branch "${branchName}" already exists ${branchConflictKind === 'local' ? 'locally' : 'on a remote'}.`
      )
    }
    throw new Error(
      `Could not find an available worktree path for "${sanitizedName}". Pick a different worktree name.`
    )
  }
  const displayNameRequest = resolveWorktreeCreateDisplayNameRequest(
    args.request.displayName,
    args.request.displayNameKind,
    args.request.name,
    args.request.cliProvenance?.kind === 'created-by-cli',
    args.request.nameWasGenerated === true
  )
  return {
    effectiveRequestedName,
    requestedDisplayName: displayNameRequest.value,
    displayNameKind: displayNameRequest.kind,
    effectiveSanitizedName,
    branchName,
    checkoutExistingBranch,
    worktreePath
  }
}

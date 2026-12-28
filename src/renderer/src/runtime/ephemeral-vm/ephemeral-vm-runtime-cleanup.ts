import type {
  EphemeralVmRuntimeRecord,
  EphemeralVmWorkspaceDeletion
} from '../../../../shared/remote-runtime/ephemeral-vm-store/ephemeral-vm-runtimes'
import type { Worktree } from '../../../../shared/worktree/types'
import {
  isRuntimeOwnedSshTargetId,
  toRuntimeExecutionHostId,
  toSshExecutionHostId,
  type ExecutionHostId
} from '../../../../shared/execution-host/execution-host'
import { composeWorktreeHostIdentity } from '../../../../shared/worktree/host-qualified-identity'
import { refreshRuntimeEnvironmentCatalog } from '@/runtime/rpc/environment-revisions/runtime-environment-pairing-refresh'

/** Destroy runtimes for removed workspaces and runtime-owned SSH targets. Share with project removal because SSH-mode main worktrees delete through that path; classify targets so callers purge only confirmed destruction. */
export type EphemeralVmCleanupSummary = {
  destroyedSshTargetIds: string[]
  retainedSshTargetIds: string[]
  /** Runtimes whose destroy ran: the provider was asked to release these machines. */
  releasedRuntimeIds: string[]
  /** Runtimes whose recipe declares no destroy, so only their provider lease releases them. */
  destroyDisabledRuntimeIds: string[]
  /** Runtimes whose destroy failed: their machines may still be allocated. */
  failedRuntimeIds: string[]
  /**
   * Every runtime matched to the request, whatever its state — including ones whose machine was
   * already released or reclaimed, and which therefore ran no destroy here.
   */
  matchedRuntimeIds: string[]
}

type RuntimeMatchSubject = Pick<
  EphemeralVmRuntimeRecord,
  'workspaceId' | 'runtimeEnvironmentId' | 'sshTargetId'
>

/**
 * Which runtime records a deletion request names.
 *
 * Why shared: a delete has to decide *before* it acts whether Orca owns the machine behind a
 * workspace, and that decision must name exactly the records the cleanup would then destroy — a
 * second spelling would let the two disagree about one record.
 */
function createRuntimeMatcher(args: {
  workspaceIds?: readonly string[]
  hostScopedWorkspaces?: readonly { workspaceId: string; executionHostId: ExecutionHostId }[]
  runtimeOwnedSshTargetIds?: readonly string[]
}): (runtime: RuntimeMatchSubject) => boolean {
  const workspaceIdSet = new Set(args.workspaceIds ?? [])
  const sshTargetIdSet = new Set(
    (args.runtimeOwnedSshTargetIds ?? []).filter((id) => isRuntimeOwnedSshTargetId(id))
  )
  const hostScopedWorkspaceIdentities = new Set(
    (args.hostScopedWorkspaces ?? []).map((target) =>
      composeWorktreeHostIdentity(target.executionHostId, target.workspaceId)
    )
  )
  return (runtime) =>
    (runtime.workspaceId !== undefined && workspaceIdSet.has(runtime.workspaceId)) ||
    (runtime.workspaceId !== undefined &&
      ((runtime.runtimeEnvironmentId !== undefined &&
        hostScopedWorkspaceIdentities.has(
          composeWorktreeHostIdentity(
            toRuntimeExecutionHostId(runtime.runtimeEnvironmentId),
            runtime.workspaceId
          )
        )) ||
        (runtime.sshTargetId !== undefined &&
          hostScopedWorkspaceIdentities.has(
            composeWorktreeHostIdentity(
              toSshExecutionHostId(runtime.sshTargetId),
              runtime.workspaceId
            )
          )))) ||
    (runtime.sshTargetId !== undefined && sshTargetIdSet.has(runtime.sshTargetId))
}

type VmOwner = Pick<
  EphemeralVmRuntimeRecord,
  'id' | 'workspaceId' | 'runtimeEnvironmentId' | 'sshTargetId' | 'cleanupStatus' | 'reclaimedAt'
>

// A re-pair can publish a new VM under the same host and workspace IDs before deletion returns.
export async function captureWorkspaceVmOwners(workspaceId: string): Promise<VmOwner[]> {
  const records = (await window.api.ephemeralVm?.listRuntimes?.(workspaceId)) ?? []
  return records
    .filter((record) => record.workspaceId === workspaceId)
    .map(({ id, workspaceId, runtimeEnvironmentId, sshTargetId, cleanupStatus, reclaimedAt }) => ({
      id,
      workspaceId,
      runtimeEnvironmentId,
      sshTargetId,
      cleanupStatus,
      reclaimedAt
    }))
}

export type PairedWorkspaceVmCleanup = {
  owners: VmOwner[]
  pendingHost: () => string | null
  workspaceId: string
  pairingRevision: () => number | null
}

type DeletedWorkspace = {
  workspaceId: string
  desktopWorktrees: () => readonly Pick<Worktree, 'id' | 'hostId' | 'isMainWorktree'>[]
}

function vmExecutionHostIds(vm: VmOwner): ExecutionHostId[] {
  return [
    ...(vm.runtimeEnvironmentId ? [toRuntimeExecutionHostId(vm.runtimeEnvironmentId)] : []),
    ...(vm.sshTargetId ? [toSshExecutionHostId(vm.sshTargetId)] : [])
  ]
}

function vmWorkspaceDeletion(
  { workspaceId, desktopWorktrees }: DeletedWorkspace,
  vm: VmOwner
): EphemeralVmWorkspaceDeletion {
  const vmHostIds = vmExecutionHostIds(vm)
  const lastSeen = desktopWorktrees().find(
    ({ id, hostId, isMainWorktree }) =>
      !isMainWorktree && id !== workspaceId && vmHostIds.some((vmHostId) => vmHostId === hostId)
  )
  return { workspaceId, lastSeenWorkspaceId: lastSeen?.id }
}

export async function cleanupEphemeralVmRuntimesForDeleted(args: {
  /** Workspace deletes only: keeps a VM not proven empty. Project removal destroys it. */
  deletedWorkspace?: DeletedWorkspace
  paired?: PairedWorkspaceVmCleanup
  workspaceIds?: readonly string[]
  /** Workspace owners whose same-id siblings on other hosts must survive. */
  hostScopedWorkspaces?: readonly {
    workspaceId: string
    executionHostId: ExecutionHostId
  }[]
  // Also destroy runtimes pinned to these raw SSH target IDs even without a matching workspace.
  runtimeOwnedSshTargetIds?: readonly string[]
}): Promise<EphemeralVmCleanupSummary> {
  const destroyedSshTargetIds = new Set<string>()
  const retainedSshTargetIds = new Set<string>()
  const releasedRuntimeIds = new Set<string>()
  const destroyDisabledRuntimeIds = new Set<string>()
  const failedRuntimeIds = new Set<string>()
  const matchedRuntimeIds = new Set<string>()
  try {
    const matchesRequest = createRuntimeMatcher(args)
    let runtimes = args.paired?.owners ?? (await window.api.ephemeralVm.listRuntimes())
    const pending = args.paired?.pendingHost()
    if (pending && args.paired) {
      const late = await captureWorkspaceVmOwners(args.paired.workspaceId).catch(() => [])
      if (args.paired.pendingHost() === pending) {
        runtimes = runtimes.concat(late.filter((row) => row.runtimeEnvironmentId === pending))
      }
    }
    const matchingRuntimes = runtimes.filter((runtime) => {
      if (!matchesRequest(runtime)) {
        return false
      }
      matchedRuntimeIds.add(runtime.id)
      // Why a reclaimed host is never matched: its records were already released because the
      // provider's lease lapsed and the machine stopped answering. Removing its workspace row is
      // Orca forgetting a host it cannot use — not a reason to run the recipe's `destroy`, which
      // could delete a machine that is still alive with the user's work on it.
      return (
        runtime.reclaimedAt === undefined &&
        (runtime.cleanupStatus !== 'succeeded' || runtime.sshTargetId !== undefined)
      )
    })
    let releasedServer = false
    for (const runtime of matchingRuntimes) {
      try {
        const cleaned = await window.api.ephemeralVm.cleanup({
          runtimeId: runtime.id,
          owner: args.paired
            ? {
                workspaceId: args.paired.workspaceId,
                pairingRevision: args.paired.pairingRevision()
              }
            : undefined,
          deletion: args.deletedWorkspace && vmWorkspaceDeletion(args.deletedWorkspace, runtime)
        })
        // Why the returned record and not "it did not throw": the IPC answers a failed destroy
        // with the record itself, so only the status says whether the machine was released.
        if (cleaned.cleanupStatus === 'failed') {
          failedRuntimeIds.add(runtime.id)
        } else if (cleaned.cleanupStatus === 'disabled') {
          destroyDisabledRuntimeIds.add(runtime.id)
        } else {
          releasedRuntimeIds.add(runtime.id)
        }
        releasedServer ||=
          runtime.runtimeEnvironmentId !== undefined || runtime.sshTargetId !== undefined
        if (runtime.sshTargetId) {
          const targetIds = cleaned.sshTargetId ? retainedSshTargetIds : destroyedSshTargetIds
          targetIds.add(runtime.sshTargetId)
        }
      } catch (error) {
        console.error('Failed to clean up ephemeral VM runtime for deleted workspace:', error)
        failedRuntimeIds.add(runtime.id)
        if (runtime.sshTargetId) {
          retainedSshTargetIds.add(runtime.sshTargetId)
        }
      }
    }
    if (releasedServer) {
      // Cleanup can forget the VM's server; purge its rows now instead of on the next catalog read.
      await refreshRuntimeEnvironmentCatalog()
    }
  } catch (error) {
    console.error('Failed to clean up ephemeral VM runtime for deleted workspace:', error)
    for (const targetId of args.runtimeOwnedSshTargetIds ?? []) {
      if (isRuntimeOwnedSshTargetId(targetId)) {
        retainedSshTargetIds.add(targetId)
      }
    }
  }
  return {
    destroyedSshTargetIds: [...destroyedSshTargetIds],
    retainedSshTargetIds: [...retainedSshTargetIds],
    releasedRuntimeIds: [...releasedRuntimeIds],
    destroyDisabledRuntimeIds: [...destroyDisabledRuntimeIds],
    failedRuntimeIds: [...failedRuntimeIds],
    matchedRuntimeIds: [...matchedRuntimeIds]
  }
}

/**
 * The runtime records this deletion request names, without touching any of them.
 *
 * Why a read-only peek: a delete has to decide whether Orca owns the machine behind a workspace
 * before it destroys anything, and the teardown that then runs the destroy must stay the only
 * writer — so the decision cannot be the cleanup.
 */
export async function listEphemeralVmRuntimesForWorkspace(args: {
  workspaceId: string
  executionHostId: ExecutionHostId | null | undefined
}): Promise<EphemeralVmRuntimeRecord[]> {
  const matchesRequest = createRuntimeMatcher(
    args.executionHostId
      ? {
          hostScopedWorkspaces: [
            { workspaceId: args.workspaceId, executionHostId: args.executionHostId }
          ]
        }
      : { workspaceIds: [args.workspaceId] }
  )
  const runtimes = await window.api.ephemeralVm.listRuntimes()
  return runtimes.filter(matchesRequest)
}

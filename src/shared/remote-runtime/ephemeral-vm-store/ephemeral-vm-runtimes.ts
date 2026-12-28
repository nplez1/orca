import { z } from 'zod'
import { lazyZodSchema } from '../../schema/lazy-zod-schema'
import {
  EphemeralVmRecipeConnectionResultSchema,
  EphemeralVmRecipeLegacyResultSchema,
  EphemeralVmRecipeResultSchema
} from '../ephemeral-vm-recipes/ephemeral-vm-recipes'
import type {
  OrcaVmRecipe,
  OrcaVmRecipeContextMenuItem
} from '../../workspace-setup/orca-yaml-hook-types'
import type { EphemeralVmFailure } from '../ephemeral-vm-recipes/ephemeral-vm-failure-copy'
import { toEphemeralVmRuntimeRecipeSnapshot as stripEphemeralVmRecipeTimeouts } from '../ephemeral-vm-recipes/ephemeral-vm-recipe-timeouts'

export const EphemeralVmRuntimeStatusSchema = lazyZodSchema(() =>
  z.enum([
    'provisioning',
    'running',
    'suspended',
    'suspend_failed',
    'resume_failed',
    'failed',
    'cleanup_pending',
    'cleanup_failed',
    'cleaned'
  ])
)

export type EphemeralVmRuntimeStatus = z.infer<typeof EphemeralVmRuntimeStatusSchema>

export const EphemeralVmCleanupStatusSchema = lazyZodSchema(() =>
  z.enum(['not_started', 'disabled', 'running', 'succeeded', 'failed'])
)

export type EphemeralVmCleanupStatus = z.infer<typeof EphemeralVmCleanupStatusSchema>

export const EphemeralVmRuntimeConnectionModeSchema = lazyZodSchema(() =>
  z.enum(['orca-server', 'ssh'])
)

const EphemeralVmRuntimeRecipeSchema = lazyZodSchema(() =>
  z
    .object({
      id: z.string().min(1),
      name: z.string().min(1),
      create: z.string().min(1),
      checkoutMode: z.enum(['orca-worktree', 'provisioned-root']).optional(),
      description: z.string().min(1).optional(),
      suspend: z.string().min(1).optional(),
      resume: z.string().min(1).optional(),
      destroy: z.string().min(1).optional(),
      destroyDisabled: z.boolean().optional()
    })
    .strict()
)

const EphemeralVmContextMenuItemSchema = lazyZodSchema(() =>
  z
    .object({
      id: z.string().min(1),
      label: z.string().min(1),
      command: z.string().min(1)
    })
    .strict()
)

/**
 * The context-menu actions a recipe contributed, snapshotted with the lifecycle commands.
 *
 * Why on the record and not inside the strict `recipe` snapshot: that snapshot is deliberately
 * strict, so a field an older build cannot parse would make the whole runtime store unreadable to
 * it. The record's own object is not strict, so an older build drops this field and keeps the host.
 */
const EphemeralVmContextMenuItemListSchema = lazyZodSchema(() =>
  z.array(EphemeralVmContextMenuItemSchema)
)

export type EphemeralVmContextMenuItem = z.infer<typeof EphemeralVmContextMenuItemSchema>

export const EphemeralVmRuntimeRecordSchema = lazyZodSchema(() =>
  z.object({
    id: z.string().min(1),
    recipeId: z.string().min(1),
    /** Snapshot lifecycle commands so later pack updates/disabling/removal cannot change an existing runtime’s cleanup. */
    recipe: EphemeralVmRuntimeRecipeSchema.optional(),
    /**
     * The provider's lease-extension verb, snapshotted with the lifecycle commands so that a later
     * `orca.yaml` edit cannot redirect it at a lease that is already running. Declared here rather
     * than inside `recipe` because that snapshot is strict and the store file is written in a shape
     * an older build has to keep reading; this object is not strict, so an older build strips and
     * ignores these fields rather than losing the whole runtime.
     */
    extend: z.string().min(1).optional(),
    /** The lifetimes the provider will sell for this host, already canonicalized when `orca.yaml`
     *  was parsed. Orca offers only these, so it can never ask for a lease that would be refused. */
    extendDurations: z.array(z.string().min(1)).optional(),
    /** The context-menu actions this host's recipe declared, snapshotted so a later `orca.yaml` edit
     *  cannot redirect a click at a different script. A host with none offers no extra items. */
    contextMenuItems: EphemeralVmContextMenuItemListSchema.optional(),
    repoId: z.string().min(1).optional(),
    /** Repo checkout the lifecycle commands ran from, so destroy still works if `repoId` stops resolving. */
    repoPath: z.string().min(1).optional(),
    projectId: z.string().min(1).optional(),
    workspaceId: z.string().min(1).optional(),
    workspaceName: z.string().min(1).optional(),
    connectionMode: EphemeralVmRuntimeConnectionModeSchema.optional(),
    runtimeEnvironmentId: z.string().min(1).optional(),
    sshTargetId: z.string().min(1).optional(),
    status: EphemeralVmRuntimeStatusSchema,
    cleanupStatus: EphemeralVmCleanupStatusSchema,
    cleanupDisabled: z.boolean().optional(),
    cleanupLastAttemptAt: z.number().finite().optional(),
    cleanupLastError: z.string().min(1).optional(),
    /** Optional open code + params so the renderer can localize `cleanupLastError`; English stays authoritative. */
    cleanupLastErrorCode: z.string().min(1).optional(),
    cleanupLastErrorParams: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
    /**
     * When Orca released this host's registrations and forgot its workspace rows, because the
     * provider's lease had lapsed and the machine was not coming back.
     *
     * Why recorded rather than left to `status`: reclamation deliberately does NOT destroy the
     * provider resource — the provider's own TTL owns it, and destroying a machine that was extended
     * out of band would take unpushed work with it. So `status` cannot say "released", and this
     * instant is what makes the reclaim idempotent and the Settings row honest.
     */
    reclaimedAt: z.number().finite().optional(),
    /**
     * The execution-host identities this runtime was reachable as when it was reclaimed.
     *
     * Why persisted: the reclaim clears `sshTargetId` and `runtimeEnvironmentId` on this record, so
     * afterwards an SSH-only host could no longer be matched to its workspace row — and the renderer
     * needs that match to forget the row when the reclaim event reached nobody.
     */
    reclaimedHostIds: z.array(z.string().min(1)).optional(),
    /** Last suspend/resume failure (English + optional code/params); cleared when one succeeds. */
    lifecycleLastError: z.string().min(1).optional(),
    lifecycleLastErrorCode: z.string().min(1).optional(),
    lifecycleLastErrorParams: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
    createdAt: z.number().finite(),
    updatedAt: z.number().finite(),
    /** Absent only on write-ahead records persisted before `create` returned a result. */
    recipeResult: EphemeralVmRecipeResultSchema.optional()
  })
)

export type EphemeralVmRuntimeRecord = z.infer<typeof EphemeralVmRuntimeRecordSchema>

/**
 * Whether this runtime is only a record now — reclaimed, or already released.
 *
 * A tombstone has no lease to count down and nothing to extend, so every surface that renders a
 * lease has to treat it as absent rather than as a host that is still there.
 */
export function isReleasedEphemeralVmRuntime(runtime: EphemeralVmRuntimeRecord): boolean {
  return (
    runtime.reclaimedAt !== undefined ||
    runtime.status === 'cleaned' ||
    runtime.cleanupStatus === 'succeeded'
  )
}

/**
 * Whether a user-initiated action on this host can still run: the host exists, and nothing is
 * tearing it down.
 *
 * Why broader than `isReleased`: a destroy in flight leaves a live-looking record whose machine may
 * already be going away, so an action offered there would fail on a machine the user is removing.
 *
 * Why shared: the workspace menu hides an action on this predicate and main refuses one on it, and
 * two spellings would let the two disagree about the same host.
 */
export function isEphemeralVmHostActionable(runtime: EphemeralVmRuntimeRecord): boolean {
  return !isReleasedEphemeralVmRuntime(runtime) && runtime.status !== 'cleanup_pending'
}

/**
 * The recipe as a runtime's snapshot stores it: only the commands the lifecycle actions run.
 *
 * Why the extend and context-menu fields are dropped: that snapshot schema is strict and
 * deliberately does not know them — they live on the record itself, so the snapshot stays
 * parseable by an older build. Leaving them in makes the snapshot unparseable here, which fails
 * the write *after* the provider has already billed for a machine, so no caller may bypass this
 * conversion. Upstream's `timeoutSeconds` is stripped first, for the same strictness, so one call
 * yields a snapshot both lines' older builds accept.
 */
export function toEphemeralVmRuntimeRecipeSnapshot(
  recipe: OrcaVmRecipe
): NonNullable<EphemeralVmRuntimeRecord['recipe']> {
  const {
    extend: _extend,
    extendDurations: _extendDurations,
    contextMenuItems: _contextMenuItems,
    ...snapshot
  } = stripEphemeralVmRecipeTimeouts(recipe)
  return snapshot
}

/** The lease-extension fields a recipe contributes to a runtime record, alongside the snapshot. */
export function toEphemeralVmRuntimeExtendFields(
  recipe: OrcaVmRecipe
): Pick<EphemeralVmRuntimeRecord, 'extend' | 'extendDurations'> {
  return {
    ...(recipe.extend ? { extend: recipe.extend } : {}),
    ...(recipe.extendDurations?.length ? { extendDurations: recipe.extendDurations } : {})
  }
}

/** The context-menu actions a recipe contributes to a runtime record, alongside the snapshot. */
export function toEphemeralVmRuntimeContextMenuFields(
  recipe: OrcaVmRecipe
): Pick<EphemeralVmRuntimeRecord, 'contextMenuItems'> {
  return recipe.contextMenuItems?.length
    ? { contextMenuItems: recipe.contextMenuItems.map(toEphemeralVmContextMenuItem) }
    : {}
}

/** Copies only the three declared fields, so a recipe object cannot smuggle extra keys into the
 *  store through a hand-written `OrcaVmRecipe` (plugin recipes are parsed elsewhere). */
function toEphemeralVmContextMenuItem(
  item: OrcaVmRecipeContextMenuItem
): EphemeralVmContextMenuItem {
  return { id: item.id, label: item.label, command: item.command }
}

export type EphemeralVmCleanupOwner = {
  workspaceId: string
  /** Null when the VM's saved server has been replaced and must be left alone. */
  pairingRevision: number | null
}

/** Present when a cleanup follows a workspace deletion: the VM stays unless proven empty. */
export type EphemeralVmWorkspaceDeletion = {
  workspaceId: string
  /** Another workspace the desktop shows on the VM, for when the VM's own list cannot be read. */
  lastSeenWorkspaceId?: string
}

export type EphemeralVmProvisionedRuntimeRecord = EphemeralVmRuntimeRecord & {
  recipeResult: NonNullable<EphemeralVmRuntimeRecord['recipeResult']>
}

export function hasEphemeralVmRecipeResult(
  runtime: EphemeralVmRuntimeRecord
): runtime is EphemeralVmProvisionedRuntimeRecord {
  return runtime.recipeResult !== undefined
}

export function requireEphemeralVmRecipeResult(
  runtime: EphemeralVmRuntimeRecord
): EphemeralVmProvisionedRuntimeRecord {
  if (!hasEphemeralVmRecipeResult(runtime)) {
    throw new Error(`Ephemeral VM runtime never finished provisioning: ${runtime.id}`)
  }
  return runtime
}

/** Fields `updateEphemeralVmRuntimeStatus` may change; undefined leaves a field as is. */
export type EphemeralVmRuntimeStatusPatch = {
  status?: EphemeralVmRuntimeStatus
  cleanupStatus?: EphemeralVmCleanupStatus
  cleanupLastAttemptAt?: number
  /** A string clears any stored code; null clears both. */
  cleanupLastError?: string | EphemeralVmFailure | null
  /** Suspend/resume failure; null clears it. */
  lifecycleLastError?: EphemeralVmFailure | null
  /** When the host's registrations were released because its lease had lapsed. */
  reclaimedAt?: number
  /** Execution-host identities the runtime was reachable as when it was reclaimed. */
  reclaimedHostIds?: string[]
  workspaceId?: string
  workspaceName?: string
  connectionMode?: EphemeralVmRuntimeRecord['connectionMode'] | null
  /** null clears it, for a host whose server registration has been released. */
  runtimeEnvironmentId?: string | null
  sshTargetId?: string | null
  recipeResult?: EphemeralVmRuntimeRecord['recipeResult']
  updatedAt?: number
}

/** Suspend/resume over IPC: failures come back as values so the code reaches the renderer catalog. */
export type EphemeralVmWorkspaceLifecycleResult =
  | { ok: true; runtime: EphemeralVmRuntimeRecord | null }
  | ({ ok: false } & EphemeralVmFailure)

export const EphemeralVmRuntimeStoreSchema = lazyZodSchema(() =>
  z.object({
    version: z.literal(1),
    runtimes: z.array(EphemeralVmRuntimeRecordSchema)
  })
)

export type EphemeralVmRuntimeStore = z.infer<typeof EphemeralVmRuntimeStoreSchema>

const RollbackEphemeralVmRuntimeRecipeSchema = lazyZodSchema(() =>
  z
    .object({
      id: z.string().min(1),
      name: z.string().min(1),
      create: z.string().min(1),
      description: z.string().min(1).optional(),
      suspend: z.string().min(1).optional(),
      resume: z.string().min(1).optional(),
      destroy: z.string().min(1).optional(),
      destroyDisabled: z.boolean().optional()
    })
    .strict()
)

export const RollbackEphemeralVmRuntimeRecordSchema = lazyZodSchema(() =>
  EphemeralVmRuntimeRecordSchema.extend({
    recipe: RollbackEphemeralVmRuntimeRecipeSchema.optional(),
    recipeResult: z.union([
      EphemeralVmRecipeLegacyResultSchema,
      EphemeralVmRecipeConnectionResultSchema
    ])
  })
)

export const RollbackEphemeralVmRuntimeStoreSchema = lazyZodSchema(() =>
  z.object({
    version: z.literal(1),
    runtimes: z.array(RollbackEphemeralVmRuntimeRecordSchema)
  })
)

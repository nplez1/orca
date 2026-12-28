import { getEphemeralVmLifetimeLossError } from '../../shared/remote-runtime/ephemeral-vm-recipes/ephemeral-vm-recipes'
import type { OrcaVmRecipe } from '../../shared/workspace-setup/orca-yaml-hook-types'
import {
  listEphemeralVmRuntimes,
  updateEphemeralVmRuntimeStatus
} from '../../shared/remote-runtime/ephemeral-vm-store/ephemeral-vm-runtime-store'
import type { EphemeralVmRuntimeRecord } from '../../shared/remote-runtime/ephemeral-vm-store/ephemeral-vm-runtimes'
import type { EphemeralVmRecipeContext } from '../../shared/remote-runtime/ephemeral-vm-recipes/ephemeral-vm-recipe-runner'
import { ShellRecipeDriver } from '../environment-providers/shell-recipe-driver'
import {
  beginEphemeralVmProvisioning,
  endEphemeralVmProvisioning,
  isEphemeralVmProvisionLive,
  persistFailedEphemeralVmStart,
  persistProvisionedEphemeralVmRuntime
} from './runtime-provisioning-persistence'
import {
  beginEphemeralVmProvisioningInFlight,
  endEphemeralVmProvisioningInFlight,
  forgetEphemeralVmProvisioningAttempt,
  recordEphemeralVmProvisioningAttempt,
  type ProvisionEphemeralVmRuntimeArgs as StoredProvisionEphemeralVmRuntimeArgs,
  type ProvisionEphemeralVmRuntimeResult
} from './runtime-provisioning'
import { getProvisionedRootResumeIntegrityError } from './resume-integrity'
import { runControlledEphemeralVmRuntimeCleanup } from './runtime-cleanup-control'
import {
  ephemeralVmFailure,
  ephemeralVmFailureFromError,
  pickEphemeralVmFailureCode,
  type EphemeralVmFailure
} from '../../shared/remote-runtime/ephemeral-vm-recipes/ephemeral-vm-failure-copy'

export type CleanupEphemeralVmRuntimeArgs = {
  userDataPath: string
  repoPath: string
  recipe: OrcaVmRecipe
  runtimeId: string
  expectedWorkspaceId?: string
  now?: number
  signal?: AbortSignal
  onStdout?: (chunk: string) => void
  onStderr?: (chunk: string) => void
}

export type CleanupEphemeralVmRuntimeResult =
  | {
      ok: true
      runtime: EphemeralVmRuntimeRecord
      skipped: boolean
    }
  | {
      ok: false
      runtime: EphemeralVmRuntimeRecord
      error: string
    }

export type SuspendEphemeralVmRuntimeResult =
  | {
      ok: true
      runtime: EphemeralVmRuntimeRecord
      skipped: boolean
    }
  | ({
      ok: false
      runtime: EphemeralVmRuntimeRecord
    } & EphemeralVmFailure)

/** Same shape as suspend: success may be a skipped no-op; failure carries the coded reason. */
export type ResumeEphemeralVmRuntimeResult = SuspendEphemeralVmRuntimeResult

/** The create's args: the stored ones plus upstream's `extraEnv`, which the project-bound runtime
 *  context supplies to the recipe. */
export type ProvisionEphemeralVmRuntimeArgs = StoredProvisionEphemeralVmRuntimeArgs & {
  extraEnv?: Record<string, string>
}

export async function provisionEphemeralVmRuntime(
  args: ProvisionEphemeralVmRuntimeArgs
): Promise<ProvisionEphemeralVmRuntimeResult> {
  const writeAhead = beginEphemeralVmProvisioning(args)
  const { instanceId } = writeAhead
  beginEphemeralVmProvisioningInFlight(instanceId)
  try {
    // The fork's own bounded attempts store, read by its startup reconcile; upstream's write-ahead
    // record above stays the durable one. Inside the `try` so a failed write still releases the
    // in-flight id and removes the unlaunched record through the catch below.
    recordEphemeralVmProvisioningAttempt(args, instanceId, writeAhead.createdAt)
    const start = await new ShellRecipeDriver(args.recipe, args.repoPath).runCreate({
      context: {
        projectId: args.projectId,
        workspaceId: args.workspaceId,
        workspaceName: args.workspaceName,
        repoUrl: args.repoUrl,
        branch: args.branch,
        ref: args.ref,
        expectedRefHead: args.expectedRefHead,
        orcaVersion: args.orcaVersion,
        instanceId: writeAhead.instanceId
      },
      ...(args.extraEnv && Object.keys(args.extraEnv).length > 0 ? { env: args.extraEnv } : {}),
      signal: args.signal,
      onSpawn: () => {
        writeAhead.launched = true
      },
      onStdout: args.onStdout,
      onStderr: args.onStderr
    })
    if (!start.ok) {
      await persistFailedEphemeralVmStart(args, writeAhead, start)
      endEphemeralVmProvisioning(args, writeAhead)
      // Why only a killed create that reported nothing keeps its row: the kill lands after the
      // release, so a destroy it started may never have finished and the user never saw the failure.
      // An abort that returned a result ran that cleanup, and one that never spawned never made a
      // machine — both leave nothing for a later startup to warn about.
      if (!(start.aborted && writeAhead.launched && !start.recipeResult)) {
        forgetEphemeralVmProvisioningAttempt(args.userDataPath, instanceId)
      }
      return { ok: false, start }
    }
    const runtime = await persistProvisionedEphemeralVmRuntime(args, start, writeAhead)
    endEphemeralVmProvisioning(args, writeAhead)
    forgetEphemeralVmProvisioningAttempt(args.userDataPath, instanceId)
    return { ok: true, start, runtime }
  } catch (error) {
    // Why the attempt row stays: an unexpected throw leaves the machine's fate unknown, and the
    // startup reconcile flagging a row is the safe direction — losing it is not.
    endEphemeralVmProvisioning(args, writeAhead, error)
    throw error
  } finally {
    endEphemeralVmProvisioningInFlight(instanceId)
  }
}

export function cleanupEphemeralVmRuntime(
  args: CleanupEphemeralVmRuntimeArgs
): Promise<CleanupEphemeralVmRuntimeResult> {
  return runControlledEphemeralVmRuntimeCleanup({
    userDataPath: args.userDataPath,
    runtimeId: args.runtimeId,
    signal: args.signal,
    run: (signal) => cleanupEphemeralVmRuntimeOnce({ ...args, signal })
  })
}

async function cleanupEphemeralVmRuntimeOnce(
  args: CleanupEphemeralVmRuntimeArgs
): Promise<CleanupEphemeralVmRuntimeResult> {
  const existing = listEphemeralVmRuntimes(args.userDataPath).find(
    (entry) => entry.id === args.runtimeId
  )
  if (!existing) {
    throw new Error(`Unknown ephemeral VM runtime: ${args.runtimeId}`)
  }
  if (args.expectedWorkspaceId !== undefined && existing.workspaceId !== args.expectedWorkspaceId) {
    throw new Error('VM workspace ownership changed before cleanup.')
  }
  if (existing.status === 'provisioning' && isEphemeralVmProvisionLive(existing.id)) {
    throw new Error(`Ephemeral VM runtime is still provisioning: ${existing.id}`)
  }
  if (existing.status === 'cleaned') {
    return {
      ok: true,
      runtime: existing,
      skipped: existing.cleanupStatus === 'disabled'
    }
  }

  const now = args.now ?? Date.now()
  const running = updateEphemeralVmRuntimeStatus(args.userDataPath, existing.id, {
    status: 'cleanup_pending',
    cleanupStatus: args.recipe.destroyDisabled ? 'disabled' : 'running',
    cleanupLastAttemptAt: now,
    cleanupLastError: null,
    updatedAt: now
  })
  const cleanup = await new ShellRecipeDriver(args.recipe, args.repoPath)
    .runDestroy({
      context: contextFromRuntime(args.repoPath, running),
      recipeResult: running.recipeResult,
      signal: args.signal,
      onStdout: args.onStdout,
      onStderr: args.onStderr
    })
    .catch((error: unknown) => ({ ok: false as const, ...ephemeralVmFailureFromError(error) }))

  if (!cleanup.ok) {
    const failure = cleanup.error
      ? { error: cleanup.error, ...pickEphemeralVmFailureCode(cleanup) }
      : ephemeralVmFailure('destroyFailed')
    const failed = updateEphemeralVmRuntimeStatus(args.userDataPath, existing.id, {
      status: 'cleanup_failed',
      cleanupStatus: 'failed',
      cleanupLastError: failure,
      updatedAt: Date.now()
    })
    return { ok: false, runtime: failed, error: failure.error }
  }

  const cleaned = updateEphemeralVmRuntimeStatus(args.userDataPath, existing.id, {
    status: 'cleaned',
    cleanupStatus: cleanup.skipped ? 'disabled' : 'succeeded',
    cleanupLastError: null,
    updatedAt: Date.now()
  })
  return { ok: true, runtime: cleaned, skipped: cleanup.skipped }
}

export async function suspendEphemeralVmRuntime(
  args: CleanupEphemeralVmRuntimeArgs
): Promise<SuspendEphemeralVmRuntimeResult> {
  const existing = listEphemeralVmRuntimes(args.userDataPath).find(
    (entry) => entry.id === args.runtimeId
  )
  if (!existing) {
    throw new Error(`Unknown ephemeral VM runtime: ${args.runtimeId}`)
  }
  if (!existing.recipeResult) {
    throw new Error(`Ephemeral VM runtime never finished provisioning: ${args.runtimeId}`)
  }
  const suspend = await new ShellRecipeDriver(args.recipe, args.repoPath).runSuspend({
    context: contextFromRuntime(args.repoPath, existing),
    recipeResult: existing.recipeResult,
    signal: args.signal,
    onStdout: args.onStdout,
    onStderr: args.onStderr
  })

  if (!suspend.ok) {
    const failure = {
      error: suspend.error ?? 'Suspend failed.',
      ...pickEphemeralVmFailureCode(suspend)
    }
    return recordLifecycleFailure(args.userDataPath, existing.id, 'suspend_failed', failure)
  }

  const suspended = updateEphemeralVmRuntimeStatus(args.userDataPath, existing.id, {
    status: suspend.skipped ? existing.status : 'suspended',
    ...(suspend.skipped ? {} : { lifecycleLastError: null }),
    updatedAt: Date.now()
  })
  return { ok: true, runtime: suspended, skipped: suspend.skipped }
}

export async function resumeEphemeralVmRuntime(
  args: CleanupEphemeralVmRuntimeArgs
): Promise<ResumeEphemeralVmRuntimeResult> {
  const existing = listEphemeralVmRuntimes(args.userDataPath).find(
    (entry) => entry.id === args.runtimeId
  )
  if (!existing) {
    throw new Error(`Unknown ephemeral VM runtime: ${args.runtimeId}`)
  }
  if (!existing.recipeResult) {
    throw new Error(`Ephemeral VM runtime never finished provisioning: ${args.runtimeId}`)
  }
  const resume = await new ShellRecipeDriver(args.recipe, args.repoPath).runResume({
    context: contextFromRuntime(args.repoPath, existing),
    recipeResult: existing.recipeResult,
    signal: args.signal,
    onStdout: args.onStdout,
    onStderr: args.onStderr
  })

  if (!resume.ok) {
    const failure = { error: resume.error, ...pickEphemeralVmFailureCode(resume) }
    return recordLifecycleFailure(args.userDataPath, existing.id, 'resume_failed', failure)
  }

  const resumeIntegrityError = resume.skipped
    ? null
    : getProvisionedRootResumeIntegrityError(existing.recipeResult, resume.result)
  if (resumeIntegrityError) {
    return recordLifecycleFailure(args.userDataPath, existing.id, 'resume_failed', {
      error: resumeIntegrityError
    })
  }

  // Why: an answer that loses the deadline would silently drop the countdown and the only
  // reconciliation this host has. The runtime is parked on resume_failed so the user sees it.
  const lostLifetimeError = resume.skipped
    ? null
    : getEphemeralVmLifetimeLossError(existing.recipeResult, resume.result, 'Resume')
  if (lostLifetimeError) {
    const failed = updateEphemeralVmRuntimeStatus(args.userDataPath, existing.id, {
      status: 'resume_failed',
      updatedAt: Date.now()
    })
    return { ok: false, runtime: failed, error: lostLifetimeError }
  }

  const runtime = updateEphemeralVmRuntimeStatus(args.userDataPath, existing.id, {
    status: 'running',
    lifecycleLastError: null,
    ...(!resume.skipped ? { recipeResult: resume.result } : {}),
    updatedAt: Date.now()
  })
  return { ok: true, runtime, skipped: resume.skipped }
}

/** Persist the failed status with its reason so the sidebar can explain it after a restart. */
function recordLifecycleFailure(
  userDataPath: string,
  runtimeId: string,
  status: 'suspend_failed' | 'resume_failed',
  failure: EphemeralVmFailure
): { ok: false; runtime: EphemeralVmRuntimeRecord } & EphemeralVmFailure {
  const runtime = updateEphemeralVmRuntimeStatus(userDataPath, runtimeId, {
    status,
    lifecycleLastError: failure,
    updatedAt: Date.now()
  })
  return { ok: false, runtime, ...failure }
}

export function contextFromRuntime(
  repoPath: string,
  runtime: EphemeralVmRuntimeRecord
): EphemeralVmRecipeContext {
  return {
    instanceId: runtime.id,
    recipeId: runtime.recipeId,
    projectId: runtime.projectId,
    workspaceId: runtime.workspaceId,
    workspaceName: runtime.workspaceName,
    repoPath
  }
}

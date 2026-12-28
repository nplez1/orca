import type {
  AgentPickerDraft,
  AgentPickerEntry
} from '../../../../../shared/agent-launch/picker/agent-launch-picker'
import type { AgentLaunchSurface } from '@/lib/agent-session/launch/routing/agent-session-launch-plan'
import type { PendingWorkspaceEmojiShortcodes } from '@/lib/workspace/display/pending-workspace-emoji-shortcodes'
import type { DirectWorkItemSetupRequest } from '@/lib/workspace/creation/work-item/direct-work-item-setup'
import type { LinkedWorkItemSummary } from '@/lib/workspace/creation/new-workspace'
import type { GitHubWorkItem } from '../../../../../shared/github/work-items/work-item-types'
import type { TuiAgent } from '../../../../../shared/agent-launch/catalog/tui-agent'
import type { WorkspaceSource as WorkspaceCreateTelemetrySource } from '../../../../../shared/workspace/creation/workspace-source'
import type { GitPushTarget, WorkspaceStatus } from '../../../../../shared/worktree/types'
import type { TaskSourceContext } from '../../../../../shared/work-items/task-source-context'
import type { WorkspaceCreationTargetHint } from '@/lib/workspace/creation/project-host-workspace-target'
import type { BaseBranchStartPoint } from '@/hooks/composer-state/workspace-target/composer-target-store'
import type { ExecutionHostId } from '../../../../../shared/execution-host/execution-host'

/** What an opener hands the new-workspace composer. */
export type ComposerModalData = {
  recovery?: {
    note: string
    agent: TuiAgent | null
    surface?: AgentLaunchSurface
    draft?: AgentPickerDraft
    entry?: AgentPickerEntry
    contextKey?: string
  }
  directSetup?: DirectWorkItemSetupRequest
  prefilledName?: string
  /** Shortcodes in `prefilledName` the user typed before the emoji dataset loaded. */
  prefilledNameShortcodes?: PendingWorkspaceEmojiShortcodes
  initialRepoId?: string
  initialEphemeralVmRecipeId?: string
  initialProjectGroupId?: string
  linkedWorkItem?: LinkedWorkItemSummary | null
  initialGitHubWorkItem?: GitHubWorkItem | null
  taskSourceContext?: TaskSourceContext | null
  initialWorkspaceTarget?: WorkspaceCreationTargetHint | null
  /** Fix the project (and host) in project windows so created workspaces always belong to this window. */
  lockProject?: boolean
  initialBaseBranch?: string
  /** The base is only the checkout start point, never a branch picked to name the workspace. */
  initialBaseBranchStartPoint?: BaseBranchStartPoint
  /** Set when an existing workspace is being copied to another host: the name and branch are
   *  implied by that workspace, so the composer shows them as fixed facts. */
  lockedWorkspaceBranch?: string
  // fork-comment-ok: the clone of a primary checkout is the copy; of any other, it is not.
  lockedWorkspaceIsPrimary?: boolean
  /** The remote the copied branch publishes to, which the target host has to recreate. */
  lockedWorkspacePushTarget?: GitPushTarget
  /** Host the copied workspace already lives on; recreating it there would only rename the branch. */
  lockedWorkspaceSourceHostId?: ExecutionHostId
  /** Paired-runtime owner of the source workspace, which counts as the same host. */
  lockedWorkspaceSourceRuntimeOwnerEnvironmentId?: string
  initialParentWorktreeId?: string
  initialWorkspaceStatus?: WorkspaceStatus
  enableIssueAutomation?: boolean
  /** Creation-surface telemetry; each opener supplies it, otherwise use unknown. */
  telemetrySource?: WorkspaceCreateTelemetrySource
  contextualTourSource?: string
  setupGuideTourRequestId?: string
}

export function hasComposerModalUnsavedDraft(
  cardProps: {
    name: string
    note: string
    branchNameOverride?: string
    linkedWorkItem?: LinkedWorkItemSummary | null
    smartNameSelection: unknown
    setupDecision?: 'run' | 'skip' | null
    defaultSetupDecision?: 'run' | 'skip' | null
    sparseSelectedPresetId?: string | null
  },
  modalData: ComposerModalData,
  pickerDraft?: AgentPickerDraft
): boolean {
  return (
    cardProps.name.trim() !== (modalData.prefilledName ?? '').trim() ||
    cardProps.note.trim() !== (modalData.recovery?.note ?? '').trim() ||
    Boolean(cardProps.branchNameOverride?.trim()) ||
    (cardProps.linkedWorkItem?.url ?? null) !== (modalData.linkedWorkItem?.url ?? null) ||
    cardProps.smartNameSelection !== null ||
    (cardProps.setupDecision ?? null) !== (cardProps.defaultSetupDecision ?? null) ||
    Boolean(cardProps.sparseSelectedPresetId) ||
    Boolean(pickerDraft?.pendingArguments?.trim() || pickerDraft?.arguments?.trim())
  )
}

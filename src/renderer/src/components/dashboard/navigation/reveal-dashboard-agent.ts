import { revealAgentPane } from '@/lib/workspace/activation/reveal-agent-pane'
import { selectActivityInboxEnabled } from '@/lib/activity-center-enabled'
import { useAppStore } from '@/store/index'
import type { DashboardRevealAgentArgs } from '../../../../../shared/agent-status/presentation/dashboard-snapshot'

/**
 * Click-to-focus from the Agent Dashboard (workspace jump or terminal preview).
 *
 * Why the workspace dispatcher rather than a bare `setActiveWorktree`: only the shared
 * sequence switches the view back to terminal, resumes sleeping agent sessions, and seeds a
 * terminal surface. A parked SSH workspace has no resident tab until those run, so the bare
 * call revealed a workspace with nothing in it (#16731).
 */
export function revealDashboardAgent(args: DashboardRevealAgentArgs): boolean {
  return revealAgentPane(
    {
      worktreeId: args.worktreeId,
      tabId: args.tabId,
      leafId: args.leafId,
      executionHostId: args.executionHostId ?? null
    },
    // Why: like Cmd-J, leave only the Activity inbox, which cannot show the workspace; the legacy Agents list highlights it.
    { showWorkspaceList: selectActivityInboxEnabled(useAppStore.getState()) }
  )
}

import { useAgentDetectionTargetForWorktree } from '@/lib/agent-session/launch/inventory/useAgentDetectionTarget'
import { useDetectedAgents } from '@/lib/agent-session/launch/inventory/useDetectedAgents'
import { useStructuredAgentLaunchStatus } from '@/lib/agent-session/launch/structured-agent-session-launch-status'
import { useAppStoreKey } from '@/store/use-app-store-keys'
import { isAgentSessionHandleProvider } from '../../../../shared/agent-session/lifecycle/provider-handles/agent-session-provider-handle'
import { DEFAULT_DISABLED_TUI_AGENTS } from '../../../../shared/agent-launch/catalog/tui-agent-selection'
import { listedAgentIds } from '../../../../shared/agent-launch/picker/agent-launch-picker-listing'
import type { TuiAgent } from '../../../../shared/agent-launch/catalog/tui-agent'

/** The preferred agent when it is enabled and detected on this worktree's host, else null. */
export function resolveLaunchableDefaultAgent(
  defaultAgent: TuiAgent | 'blank' | null | undefined,
  detectedIds: readonly TuiAgent[] | null,
  disabledAgents: Iterable<unknown> | null | undefined
): TuiAgent | null {
  if (!defaultAgent || defaultAgent === 'blank' || detectedIds === null) {
    return null
  }
  const disabledList =
    disabledAgents == null ? undefined : Array.from(disabledAgents as Iterable<unknown>)
  return listedAgentIds({ detected: detectedIds, disabled: disabledList }).includes(defaultAgent)
    ? defaultAgent
    : null
}

/**
 * The default agent a tab-bar launch surface may offer, plus whether a structured launch for
 * it is already in flight. `enabled: false` skips detection entirely — floating panels own
 * their agent affordance and must not probe the synthetic floating worktree.
 */
export function useTabBarDefaultAgent(
  worktreeId: string,
  enabled = true
): { agent: TuiAgent | null; isAgentLaunchPending: boolean } {
  const detectionTarget = useAgentDetectionTargetForWorktree(worktreeId)
  const { detectedIds } = useDetectedAgents(enabled ? detectionTarget : undefined)
  const defaultAgent = useAppStoreKey('settings', (settings) => settings?.defaultTuiAgent ?? null)
  const disabledAgents = useAppStoreKey(
    'settings',
    (settings) => settings?.disabledTuiAgents ?? DEFAULT_DISABLED_TUI_AGENTS
  )
  // One hook per structured provider: the launch registry is keyed by agent, and hooks
  // cannot run inside a render loop.
  const structuredLaunchStatusByAgent = {
    claude: useStructuredAgentLaunchStatus(worktreeId, 'claude'),
    codex: useStructuredAgentLaunchStatus(worktreeId, 'codex')
  }

  const agent = enabled
    ? resolveLaunchableDefaultAgent(defaultAgent, detectedIds, disabledAgents)
    : null
  const isAgentLaunchPending =
    agent !== null &&
    isAgentSessionHandleProvider(agent) &&
    structuredLaunchStatusByAgent[agent] === 'pending'

  return { agent, isAgentLaunchPending }
}

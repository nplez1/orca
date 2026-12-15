import type { TerminalIdentitySource } from '../identity/terminal-identity-source'
/** Use graph-sequenced evidence: self-consistency cannot prove attachment, while pending spawns and lost graphs cannot prove detachment (#18191, #7587). */
import { parsePaneKey } from '../../../../shared/workspace-layout/stable-pane-id'
import type { RuntimePtyWorktreeRecord } from '../records/runtime-terminal-state-records'
import type { PtyPane } from './pty-pane-query'

export type RecordedPtySurface = Pick<
  RuntimePtyWorktreeRecord,
  'ptyId' | 'tabId' | 'paneKey' | 'surfaceRecordedAtGraphSequence'
>

/** Allow the one serialized renderer graph already in flight when a spawn names its pane (#7587). */
export function spawnSurfaceClaimSequence(graphSequence: number): number {
  return graphSequence + 1
}

/** Confirm the PTY's worktree binding in main's identity index. */
type SurfaceWrites = Pick<TerminalIdentitySource, 'confirmPtyWorktree'>

export function recordPtySurface(source: SurfaceWrites, pty: RecordedPtySurface): void {
  // A pane is a binding, so worktree stops and sleep act on it even if a cwd guess filed it (#36716).
  source.confirmPtyWorktree(pty)
}

export type PtySurfaceTopology = {
  /** Monotonic count of authoritative graph statements applied so far. */
  graphSequence: number
  /** The ptyId the graph currently binds to this pane, or undefined when it holds no such pane. */
  ptyIdHoldingPane: (tabId: string, leafId: string) => string | null | undefined
}

/** Keep an uncontradicted claim; false reports a live PTY whose surface is gone.
 *
 *  `ptyConnected` is the record's own view of the process, not the graph's: a renderer publishes a
 *  leaf without a PTY whenever it has not mounted that pane (a background tab, a parked view) or has
 *  not re-learned a restored one's binding, and neither is a statement that the surface is gone. So an
 *  unbound leaf keeps a claim that the record still backs, while a leaf bound to another PTY, a pane
 *  the graph no longer publishes, and a disconnected record all report the surface lost
 *  (#18191, #232). */
export function ptyHoldsRecordedSurface(
  ptyId: string,
  recorded: PtyPane,
  topology: PtySurfaceTopology,
  ptyConnected: boolean
): boolean {
  const pane = parsePaneKey(recorded.paneKey ?? '')
  if (!recorded.tabId || !pane || pane.tabId !== recorded.tabId) {
    return false
  }
  if (recorded.recordedAtGraphSequence >= topology.graphSequence) {
    return true
  }
  const holding = topology.ptyIdHoldingPane(pane.tabId, pane.leafId)
  return holding === ptyId || (holding === null && ptyConnected)
}

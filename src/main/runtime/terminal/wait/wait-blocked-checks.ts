import type {
  RuntimePtyWorktreeRecord,
  RuntimeLeafRecord
} from '../records/runtime-terminal-state-records'
import {
  appendWaitBlockedCarry,
  createWaitBlockedCheckState,
  matchWaitBlockedKeyword,
  readWaitBlockedCarry,
  resetWaitBlockedCarry
} from './wait-blocked-check-state'
import { isScreenInteractivePromptReason } from '../../../../shared/agent-screen-prompt'
import type { WaitBlockedCheckState } from './wait-blocked-check-state'
import { readTerminalTailPreview } from '../output/tail/terminal-tail-state'
import {
  computeTerminalTailWaitState,
  tailGainedNewerBlockedReason
} from './terminal-wait-tail-state'

const WAIT_BLOCKED_CHECK_MIN_INTERVAL_MS = 50

// Copilot's phrases are deliberately absent from the keyword pattern so its own latch reports them.
const COPILOT_DIALOG_PHRASES = [
  'do you want to run this command',
  'do you want to allow this access',
  'tell copilot what to do',
  'copilot needs information',
  'ctrl+d decline'
]

function hasCopilotDialogCandidate(text: string): boolean {
  const lowerCased = text.toLowerCase()
  return COPILOT_DIALOG_PHRASES.some((phrase) => lowerCased.includes(phrase))
}

export type WaitBlockedChecksHost = {
  getPty(ptyId: string): RuntimePtyWorktreeRecord | undefined
  getLeaves(ptyId: string): readonly RuntimeLeafRecord[]
  recordPermissionObservation(ptyId: string): void
  paneKeyOfPty(ptyId: string): string | null
  notePaneScreenPromptGained(paneKey: string): void
}

/** Stamps when a terminal's tail last gained a blocking prompt, scanning at most once per burst interval. */
export class WaitBlockedChecks {
  // Coalesce tail scans without losing the final chunk in a burst.
  private readonly states = new Map<string, WaitBlockedCheckState>()

  constructor(private readonly host: WaitBlockedChecksHost) {}

  schedule(ptyId: string, appendedText: string, at: number): void {
    let state = this.states.get(ptyId)
    if (!state) {
      state = createWaitBlockedCheckState()
      this.states.set(ptyId, state)
    }
    const keywordWindow = `${state.keywordCarry}${appendedText}`
    const copilotCandidate = hasCopilotDialogCandidate(keywordWindow)
    const keywordHit = matchWaitBlockedKeyword(state, appendedText)
    if (copilotCandidate !== state.copilotCandidate) {
      const paneKey = copilotCandidate ? this.host.paneKeyOfPty(ptyId) : null
      if (!copilotCandidate) {
        state.copilotCandidate = false
      } else if (paneKey) {
        // Why the latch only once reported: a pane that cannot be resolved yet must not swallow the report.
        state.copilotCandidate = true
        queueMicrotask(() => this.host.notePaneScreenPromptGained(paneKey))
      }
    }
    appendWaitBlockedCarry(state.appended, appendedText)
    const elapsed = at - state.lastAt
    if (keywordHit || elapsed >= WAIT_BLOCKED_CHECK_MIN_INTERVAL_MS || elapsed < 0) {
      this.run(ptyId, state, at)
      return
    }
    if (!state.timer) {
      // Why trailing edge: the final chunks of a burst must still be
      // evaluated or a prompt arriving right after a flood would go
      // unstamped until the next output.
      state.timer = setTimeout(() => {
        state.timer = null
        this.run(ptyId, state, Date.now())
      }, WAIT_BLOCKED_CHECK_MIN_INTERVAL_MS - elapsed)
    }
  }

  /** Runs a pending trailing-edge scan now, so a reader never judges blocked text its stamp lags. */
  flushPending(ptyId: string): void {
    const state = this.states.get(ptyId)
    if (!state?.timer) {
      return
    }
    clearTimeout(state.timer)
    state.timer = null
    this.run(ptyId, state, Date.now())
  }

  private run(ptyId: string, state: WaitBlockedCheckState, at: number): void {
    const pty = this.host.getPty(ptyId)
    if (!pty) {
      resetWaitBlockedCarry(state.appended)
      return
    }
    const nextWaitState = computeTerminalTailWaitState(pty.tailBuffer, pty.tailPartialLine, () =>
      readTerminalTailPreview(pty)
    )
    const previousWaitState = state.lastWaitState ?? {
      waitText: '',
      signal: null,
      fromTail: false
    }
    if (
      tailGainedNewerBlockedReason(
        previousWaitState,
        nextWaitState,
        readWaitBlockedCarry(state.appended)
      )
    ) {
      pty.waitBlockedAt = at
      // Trailing scans run after onPtyData copies stamps to leaves; refresh those stamps before pane-backed waits read them.
      for (const leaf of this.host.getLeaves(ptyId)) {
        if (leaf.tailBuffer === pty.tailBuffer) {
          leaf.waitBlockedAt = at
        }
      }
      this.host.recordPermissionObservation(ptyId)
      // Why only these reasons: a startup, trust or update dialog is not a wait on a person.
      const paneKey = this.host.paneKeyOfPty(ptyId)
      if (
        paneKey &&
        nextWaitState.signal &&
        isScreenInteractivePromptReason(nextWaitState.signal.reason)
      ) {
        // Why deferred: this runs inside the PTY data path, before this scan records the state it compared.
        queueMicrotask(() => this.host.notePaneScreenPromptGained(paneKey))
      }
    }
    state.lastAt = at
    state.lastWaitState = nextWaitState
    resetWaitBlockedCarry(state.appended)
  }

  /** Drops a stamp whose dialog the screen proved erased; a newly painted blocker stamps again. */
  clearStamp(ptyId: string): void {
    const pty = this.host.getPty(ptyId)
    if (pty) {
      pty.waitBlockedAt = null
    }
    // The screen is the whole PTY's evidence, so leaves with a diverged tail clear too.
    for (const leaf of this.host.getLeaves(ptyId)) {
      leaf.waitBlockedAt = null
    }
  }

  // Prime seeded history without timestamps; only newly gained prompts in live output may stamp waitBlockedAt.
  primeBaselineFromSeededTail(ptyId: string): void {
    const pty = this.host.getPty(ptyId)
    if (!pty) {
      return
    }
    let state = this.states.get(ptyId)
    if (!state) {
      state = createWaitBlockedCheckState()
      this.states.set(ptyId, state)
    }
    if (state.lastWaitState === null) {
      state.lastWaitState = computeTerminalTailWaitState(pty.tailBuffer, pty.tailPartialLine, () =>
        readTerminalTailPreview(pty)
      )
    }
  }

  forget(ptyId: string): void {
    const state = this.states.get(ptyId)
    if (state?.timer) {
      clearTimeout(state.timer)
    }
    this.states.delete(ptyId)
  }
}

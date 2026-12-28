import {
  isScreenInteractivePromptReason,
  type ScreenPromptObservation
} from '../../../../shared/agent-screen-prompt'
import { detectTerminalWaitBlockedReason } from './terminal-wait-detection'
import { getPiStateTitleStatus } from '../../../../shared/agent-status/title/providers/pi-state-title-marker'
import { PiAskDialogScreenGained } from '../../pi-ask-dialog-screen'
import { CopilotScreenPromptGained } from '../../copilot-screen-prompt'
import type { RuledScreen } from './screen-input-veto'

export type PaneScreenPromptPorts = {
  getHandleForPane(paneKey: string): string | undefined
  getPtyIdForHandle(handle: string): string
  getSnapshot(
    handle: string,
    ptyId: string
  ): { title?: string | null; waitText: string; waitBlockedAt?: number | null }
  readRuledScreen(ptyId: string): RuledScreen | null
  readCaughtUpRuledScreen(ptyId: string): RuledScreen | null
  readLiveScreenLines(ptyId: string): string[] | null
  notifyGained(paneKey: string): void
}

/** What a pane's screen says about a dialog holding it, for the hook store to corroborate a row
 *  whose agent cannot report one itself. */
export class PaneScreenPrompts {
  /** The pane's own first-seen clock for a pi card; see PiAskDialogScreenGained. */
  private readonly piAskDialogs = new PiAskDialogScreenGained()
  private readonly copilotDialogs = new CopilotScreenPromptGained()

  constructor(private readonly ports: PaneScreenPromptPorts) {}

  /** The interactive dialog the pane's screen is holding, `null` when it holds none the blocked-text
   *  layer reads as a person being asked something, and `undefined` when there is no terminal to ask. */
  readPaneScreenPrompt(
    paneKey: string,
    agentType: string | undefined
  ): ScreenPromptObservation | null | undefined {
    const handle = this.ports.getHandleForPane(paneKey)
    if (!handle) {
      return undefined
    }
    if (agentType === 'pi') {
      return this.readPiAskDialogPrompt(handle)
    }
    if (agentType === 'copilot') {
      try {
        const ptyId = this.ports.getPtyIdForHandle(handle)
        const screen = this.ports.readCaughtUpRuledScreen(ptyId)
        return screen ? this.copilotDialogs.observe(ptyId, screen.lines) : undefined
      } catch {
        return undefined
      }
    }
    try {
      const snapshot = this.ports.getSnapshot(handle, this.ports.getPtyIdForHandle(handle))
      const reason = detectTerminalWaitBlockedReason(snapshot.waitText)
      if (!reason || !isScreenInteractivePromptReason(reason)) {
        return null
      }
      return { reason, since: snapshot.waitBlockedAt ?? 0 }
    } catch {
      return undefined
    }
  }

  /** Drops the pane's screen-evidence clock; see CopilotScreenPromptGained.forget. */
  forgetPaneScreenPrompt(paneKey: string): void {
    try {
      const handle = this.ports.getHandleForPane(paneKey)
      if (!handle) {
        return
      }
      this.copilotDialogs.forget(this.ports.getPtyIdForHandle(handle))
    } catch {
      // Why swallowed: this runs inside the store's commit path for every stored row.
    }
  }

  private readPiAskDialogPrompt(handle: string): ScreenPromptObservation | null | undefined {
    try {
      const ptyId = this.ports.getPtyIdForHandle(handle)
      const snapshot = this.ports.getSnapshot(handle, ptyId)
      if (getPiStateTitleStatus(snapshot.title ?? '') !== 'permission') {
        this.piAskDialogs.forget(ptyId)
        return null
      }
      const screen = this.ports.readRuledScreen(ptyId)
      const lines = screen ? screen.lines : this.ports.readLiveScreenLines(ptyId)
      const card = this.piAskDialogs.observe(ptyId, lines)
      if (card) {
        return { ...card, current: true }
      }
      if (screen && !screen.alternateScreen) {
        return undefined
      }
      return { ...this.piAskDialogs.observeClaim(ptyId), current: true }
    } catch {
      return undefined
    }
  }

  /** Whether the pane's own title still claims a dialog is open. */
  paneClaimsDialog(paneKey: string, agentType: string | undefined): boolean {
    if (agentType !== 'pi') {
      return false
    }
    try {
      const handle = this.ports.getHandleForPane(paneKey)
      if (!handle) {
        return false
      }
      const snapshot = this.ports.getSnapshot(handle, this.ports.getPtyIdForHandle(handle))
      return getPiStateTitleStatus(snapshot.title ?? '') === 'permission'
    } catch {
      return false
    }
  }

  /** The tail gained a dialog this pane must answer: tell the store now rather than wait its timer. */
  notePaneScreenPromptGained(paneKey: string): void {
    this.ports.notifyGained(paneKey)
  }
}

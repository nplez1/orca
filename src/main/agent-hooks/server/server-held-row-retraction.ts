import type { PaneKeyAliases } from './panes/pane-key-aliases'
import type { PaneStatusGate } from './panes/pane-status-gate'
import type { StatusPersistence } from './persistence/status-persistence'
import type { HookStatusRows } from './rows/hook-status-rows'
import { retainedProviderSessionRow } from './rows/retained-provider-session-row'
import type { StatusRowCommits } from './rows/status-row-commits'
import type { StatusRowRemoval } from './rows/status-row-removal'
import type { StatusSubscribers } from './rows/status-subscribers'

/** Retires a row the listener withdrew while normalizing a post.
 *
 * Its own link in the chain, and a fork-owned file, because the descendant lane retracts a held row
 * where no row can be published (#397) — so the deletion is performed and announced here, through
 * the path `dropStatusEntry` uses, rather than by the bare delete the listener could reach. */
export class HeldRowRetraction {
  constructor(
    private readonly parts: {
      rows: HookStatusRows
      aliases: Pick<PaneKeyAliases, 'resolve'>
      paneGate: Pick<PaneStatusGate, 'decide'>
      removal: Pick<StatusRowRemoval, 'delete'>
      commits: Pick<StatusRowCommits, 'commit'>
      persistence: Pick<StatusPersistence, 'schedule'>
      subscribers: Pick<StatusSubscribers, 'emitPaneCleared'>
    }
  ) {}

  /** Retire the held row a retracted pane still has stored.
   *
   *  Only a row carrying descendants is the descendant lane's own; anything else is another lane's
   *  row, or the identity-only record a previous retirement left behind. */
  retractHeldStatusEntry(paneKey: string): void {
    const resolvedPaneKey = this.parts.aliases.resolve(paneKey)
    const held = this.parts.rows.get(resolvedPaneKey)
    if (!held || held.providerSessionOnly === true || (held.payload.subagents?.length ?? 0) === 0) {
      return
    }
    // A post a fence refuses must not retire the row its owner still holds.
    if (
      this.parts.paneGate.decide(resolvedPaneKey, {
        source: held.source,
        launchToken: held.launchToken
      }) === 'suppress'
    ) {
      return
    }
    const deleted = this.parts.removal.delete(resolvedPaneKey, { preserveAuthority: true })
    if (!deleted) {
      return
    }
    const resumeIdentity = retainedProviderSessionRow(deleted)
    const retained = resumeIdentity
      ? {
          ...resumeIdentity,
          // Why stripped: the child this hold named has left, and a retained record that still named
          // it would be retracted a second time by the next drain.
          payload: { ...resumeIdentity.payload, subagents: undefined, mainAgent: undefined }
        }
      : null
    if (retained) {
      this.parts.rows.write(retained, 'main-status-cleanup')
    }
    this.parts.commits.commit(deleted, retained)
    this.parts.persistence.schedule()
    // Why the pane-clear and not a drop: the clear is the one that reaches the renderer, and the pane
    // this names keeps its PTY and its agent — only the row that was standing is gone.
    this.parts.subscribers.emitPaneCleared({ paneKey: deleted.paneKey })
  }
}

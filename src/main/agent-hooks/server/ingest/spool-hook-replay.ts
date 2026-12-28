import { isAgentHookSource } from '#shared/agent-hook-listener/transport/agent-hook-relay'
import {
  buildSpoolHookBody,
  type SpoolRecord
} from '#shared/agent-hook-listener/transport/agent-hook-spool'
import type { AgentExits } from '../exits/agent-exits'
import type { LaunchAuthority } from '../panes/launch-authority'
import type { PaneKeyAliases } from '../panes/pane-key-aliases'
import type { PaneStatusGate } from '../panes/pane-status-gate'
import type { HookStatusRows } from '../rows/hook-status-rows'
import type { RuntimeObservedPanes } from '../rows/runtime-observed-panes'
import type { HookServerRun } from '../transport/hook-server-run'
import type { HookTranscriptPolls } from '../turns/hook-transcript-polls'
import type { HeldRowRetraction } from '../server-held-row-retraction'
import type { HookOwnerChecks } from './hook-owner-checks'
import type { HookTranscriptPrefetch, PrefetchedHookScope } from './hook-transcript-prefetch'
import type { LocalHookAdmission } from './local-hook-admission'
import type { LocalHookFollowUp } from './local-hook-follow-up'
import type { LocalHookNormalizer } from './local-hook-normalizer'

/** The row's arrival stamp, when this process still holds a row for the pane. */
export function statusRowReceivedAt(row: unknown): number | undefined {
  if (!row || typeof row !== 'object' || !('receivedAt' in row)) {
    return undefined
  }
  return typeof row.receivedAt === 'number' ? row.receivedAt : undefined
}

/**
 * Whether a replay drained while hooks are live is newer than the row the pane held when the drain
 * started.
 *
 * Why the drain-start watermark and not the live row: applying a replay stamps its own row, so a
 * drain of two records for one pane would drop the second one — and a `Stop` spooled right behind a
 * prompt is exactly the pair a brief stall produces. Within one drain the per-pane file is in write
 * order, so only the pre-drain state has to be compared against.
 *
 * Why this is a rule and not an inline comparison: the spool stamp is whole seconds, so a record
 * written alongside a live arrival looks older than it is. Treating that as stale costs one replay,
 * bounded by the next event; applying it would move the pane backwards.
 */
export function spoolReplayIsNewer(
  record: SpoolRecord,
  rowReceivedAt: number | undefined
): boolean {
  return rowReceivedAt === undefined || record.receivedAt > rowReceivedAt
}

/** Replays hooks an agent spooled to disk while this server was away: durable evidence, not a live observation. */
export class SpoolHookReplay {
  constructor(
    private readonly parts: {
      rows: Pick<HookStatusRows, 'state'>
      run: Pick<HookServerRun, 'fence'>
      aliases: Pick<PaneKeyAliases, 'resolve' | 'normalizeHookBody'>
      localHooks: Pick<LocalHookAdmission, 'accepts'>
      normalizer: Pick<LocalHookNormalizer, 'normalize'>
      retraction: Pick<HeldRowRetraction, 'retractHeldStatusEntry'>
      ownerChecks: Pick<HookOwnerChecks, 'check'>
      transcriptPrefetch: Pick<HookTranscriptPrefetch, 'prefetchSpool'>
      exits: Pick<AgentExits, 'get'>
      paneGate: Pick<PaneStatusGate, 'decide'>
      launchAuthority: Pick<LaunchAuthority, 'observe'>
      followUp: Pick<LocalHookFollowUp, 'applyReplay'>
      transcriptPolls: Pick<HookTranscriptPolls, 'requestAfterReplay'>
      observedPanes: Pick<RuntimeObservedPanes, 'forget'>
    }
  ) {}

  /** `answerBy`: the one deadline a whole drain shares for its owner checks. */
  replay(record: SpoolRecord, answerBy?: number): Promise<void> | void {
    if (
      !isAgentHookSource(record.source) ||
      !this.parts.localHooks.accepts(record.source, record)
    ) {
      return
    }
    const current = this.parts.run.fence()
    const applyWhileCurrent = (prefetched?: PrefetchedHookScope) => {
      try {
        if (!current()) {
          throw new Error('Status hook spool replay interrupted')
        }
        const run = () => this.apply(record, body)
        ;(prefetched?.run ?? ((fn: () => void) => fn()))(run)
      } finally {
        prefetched?.release()
      }
    }
    const source = record.source
    const body = this.parts.aliases.normalizeHookBody(buildSpoolHookBody(record))
    const pending = this.parts.ownerChecks.check(source, body, answerBy)
    if (source === 'codex' || source === 'antigravity') {
      return Promise.resolve(pending)
        .then(() =>
          this.parts.transcriptPrefetch.prefetchSpool(this.parts.rows.state, source, body)
        )
        .then(applyWhileCurrent)
    }
    return pending ? pending.then(() => applyWhileCurrent()) : applyWhileCurrent()
  }

  private apply(record: SpoolRecord, body: unknown): void {
    if (
      !isAgentHookSource(record.source) ||
      !this.parts.localHooks.accepts(record.source, record)
    ) {
      return
    }
    const normalized = this.parts.normalizer.normalize(record.source, body, true)
    // A record that only retracts a held row still addresses the pane it was held for.
    const addressedPaneKey = normalized.event?.paneKey ?? normalized.retractedHold
    if (addressedPaneKey === undefined) {
      return
    }
    const exit = this.parts.exits.get(this.parts.aliases.resolve(addressedPaneKey))
    // Whole-second spool timestamps prove pre-exit ownership only with a full second of separation.
    if (exit && record.receivedAt + 1000 <= exit.at) {
      return
    }
    // Why only on the timer drain (the record says so): the startup replay runs before the listener
    // binds, so every spooled record predates any live event and the exit-second rule above already
    // settles it. A drain that runs while hooks are live must not apply a record the pane has already
    // moved past — a timed-out prompt that a later Stop superseded would otherwise flip the pane back
    // to "working". The watermark is the row stamp the drain captured before it applied anything.
    if (record.requireNewerThanRow === true) {
      const watermark =
        typeof record.replayRowReceivedAt === 'number' ? record.replayRowReceivedAt : undefined
      if (!spoolReplayIsNewer(record, watermark)) {
        return
      }
    }
    if (!normalized.event) {
      if (normalized.retractedHold !== undefined) {
        this.parts.retraction.retractHeldStatusEntry(normalized.retractedHold)
      }
      return
    }
    const replay = { ...normalized.event, isReplay: true as const }
    const statusDisposition = this.parts.paneGate.decide(replay.paneKey, {
      source: record.source,
      hookEventName: replay.hookEventName,
      isReplay: true,
      hasExplicitPrompt: replay.hasExplicitPrompt,
      launchToken: replay.launchToken
    })
    if (statusDisposition !== 'accept') {
      return
    }
    this.parts.launchAuthority.observe(replay)
    const row = this.parts.followUp.applyReplay(
      record.source,
      body,
      replay,
      normalized,
      record.receivedAt
    )
    // Replay defers children whose rollout path is unresolved; only the poll finds and reads them.
    if (row && record.source === 'codex') {
      this.parts.transcriptPolls.requestAfterReplay(body, row)
    }
    if (replay.payload.state !== 'done') {
      this.parts.observedPanes.forget(this.parts.aliases.resolve(replay.paneKey))
    }
  }
}

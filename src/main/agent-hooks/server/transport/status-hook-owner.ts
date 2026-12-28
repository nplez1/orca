import { hookRootAnswerDeadline } from '#shared/agent-hook-listener/presence/hook-root-attempts'
import {
  drainAgentHookSpoolAsync,
  type SpoolRecord
} from '#shared/agent-hook-listener/transport/agent-hook-spool'
import type { AgentPresenceChecks } from '../exits/agent-presence-checks'
import { statusRowReceivedAt, type SpoolHookReplay } from '../ingest/spool-hook-replay'
import type { LaunchAuthority } from '../panes/launch-authority'
import type { PaneKeyAliases } from '../panes/pane-key-aliases'
import type { RestoredStatus } from '../persistence/restored-status'
import type { StatusPersistence } from '../persistence/status-persistence'
import type { HookStatusRows } from '../rows/hook-status-rows'
import type { ScreenPromptWiring } from '../server-screen-prompt-wiring'
import type { ClaudeHelperKills } from '../turns/claude-helper-kills'
import type { TerminalModelWaits } from '../turns/terminal-model-waits'
import type { HookServerRun } from './hook-server-run'
import type { HookServerRuntimeEnv } from './hook-server-runtime-env'

/** How often a spooled post that never reached the listener is replayed while Orca runs. */
export const STATUS_SPOOL_DRAIN_INTERVAL_MS = 5_000

/** Restores what an earlier run saved, and replays the hooks it missed, before the first live hook
 *  is taken; loaded once per server, however often its hooks are switched. */
export class StatusHookOwner {
  private loaded = false
  private loading: Promise<void> | null = null
  private restoredOwnersChecked: Promise<void> = Promise.resolve()
  private hydrationReady: Promise<void> = Promise.resolve()
  private spoolDrainTimer: ReturnType<typeof setInterval> | null = null
  private spoolDrainInFlight: Promise<void> | null = null
  /** Opens what a `holdIngress` start left closed; set only while it is held. */
  private heldIngress: (() => Promise<void>) | null = null

  constructor(
    private readonly parts: {
      run: Pick<HookServerRun, 'fence' | 'statusHooksEnabled'>
      persistence: Pick<StatusPersistence, 'filePath'>
      restored: Pick<RestoredStatus, 'hydrate'>
      modelWaits: Pick<TerminalModelWaits, 'resumeRestoredTurns'>
      launchAuthority: Pick<LaunchAuthority, 'captureRestored' | 'tokenHashes'>
      runtimeEnv: Pick<HookServerRuntimeEnv, 'endpointDir'>
      aliases: Pick<PaneKeyAliases, 'resolve'>
      rows: Pick<HookStatusRows, 'state'>
      spool: Pick<SpoolHookReplay, 'replay'>
      presence: Pick<AgentPresenceChecks, 'check'>
      helperKills: Pick<ClaudeHelperKills, 'activate'>
      screenPrompt: Pick<ScreenPromptWiring, 'adoptHydratedScreenPromptRows'>
    }
  ) {}

  getStatusCacheHydrationReady(): Promise<void> {
    return this.hydrationReady
  }

  get isLoaded(): boolean {
    return this.loaded
  }

  holdIngress(open: (() => Promise<void>) | null): void {
    this.heldIngress = open
  }

  get isIngressHeld(): boolean {
    return this.heldIngress !== null
  }

  takeHeldIngress(): (() => Promise<void>) | null {
    const open = this.heldIngress
    this.heldIngress = null
    return open
  }

  load(): Promise<void> {
    // A held load skips the spool, so it is never shared: the open's own load must be the one that drains it.
    if (this.heldIngress) {
      return this.loadNow()
    }
    this.loading ??= this.loadNow().finally(() => {
      this.loading = null
    })
    // Why: publish this phase separately so snapshot readers can proceed as
    // soon as durable state is ready, without waiting for listener binding.
    this.hydrationReady = this.loading
    return this.loading
  }

  /** Settles once replayed hooks are in and each replayed pane's agent was probed once. */
  whenRestoredOwnersChecked(): Promise<void> {
    return (this.loading ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => this.restoredOwnersChecked)
  }

  /** The next start loads again. */
  unload(): void {
    this.loaded = false
    this.stopSpoolDrain()
    this.hydrationReady = Promise.resolve()
  }

  private async loadNow(): Promise<void> {
    const current = this.parts.run.fence()
    if (!this.loaded) {
      // Hydrate before binding so the first live hook sees restored ownership.
      if (this.parts.persistence.filePath) {
        this.parts.restored.hydrate()
        this.parts.modelWaits.resumeRestoredTurns()
      }
      this.parts.launchAuthority.captureRestored()
      // Held, the offline spool stays unread: draining consumes it, and no undo puts it back.
      if (this.heldIngress) {
        return
      }
      // Drain before binding so replay cannot race live hooks.
      if (this.parts.runtimeEnv.endpointDir) {
        const replayedPaneKeys = new Set<string>()
        await this.drainSpool(this.parts.runtimeEnv.endpointDir, current, replayedPaneKeys)
        if (!current()) {
          return
        }
        // Replayed owners may have died while Orca was down; probe each pane once.
        this.restoredOwnersChecked = Promise.allSettled(
          [...replayedPaneKeys].map((paneKey) => this.parts.presence.check(paneKey))
        ).then(() => undefined)
      }
      this.loaded = true
      this.parts.screenPrompt.adoptHydratedScreenPromptRows()
      this.parts.helperKills.activate()
    }
    this.startSpoolDrain()
  }

  /**
   * Why a timer: the shell hook spools a post it could not deliver, and the spool used to be read
   * exactly once — before the listener bound — so a Stop lost to a brief main-process stall waited
   * for the next event or the next launch. A replay is safe to repeat: the launch-token check and the
   * replay disposition already refuse a stale record, and a torn line stays for the next tick.
   */
  startSpoolDrain(): void {
    if (this.spoolDrainTimer !== null || !this.parts.runtimeEnv.endpointDir || !this.loaded) {
      return
    }
    this.spoolDrainTimer = setInterval(() => this.drainLiveSpool(), STATUS_SPOOL_DRAIN_INTERVAL_MS)
    this.spoolDrainTimer.unref?.()
  }

  stopSpoolDrain(): void {
    if (this.spoolDrainTimer !== null) {
      clearInterval(this.spoolDrainTimer)
      this.spoolDrainTimer = null
    }
  }

  private drainLiveSpool(): void {
    if (!this.parts.runtimeEnv.endpointDir || !this.parts.run.statusHooksEnabled) {
      return
    }
    // Why one drain at a time: a slow tick must not overlap the next one and ingest a record twice.
    this.spoolDrainInFlight ??= this.drainLiveSpoolOnce().finally(() => {
      this.spoolDrainInFlight = null
    })
  }

  private async drainLiveSpoolOnce(): Promise<void> {
    const endpointDir = this.parts.runtimeEnv.endpointDir
    if (!endpointDir) {
      return
    }
    const current = this.parts.run.fence()
    // Why captured here: applying a replay stamps its own row, so a drain of two records for one pane
    // would drop the second one. This is the state the drain started from, and within the drain each
    // per-pane file is already in write order.
    const rowStamps = this.captureStatusRowStamps()
    try {
      await drainAgentHookSpoolAsync({
        endpointDir,
        getPersistedLaunchTokenHash: (paneKey) =>
          this.parts.launchAuthority.tokenHashes.get(this.parts.aliases.resolve(paneKey)),
        ingest: async (record: SpoolRecord) => {
          if (!current()) {
            throw new Error('Status hook spool replay interrupted')
          }
          // Why the marker and not the startup drain: only a drain that runs while hooks are live can
          // apply a record the pane has already moved past. It rides on the record the same way
          // `isReplay` does, so neither the ingest signature nor its callers change.
          await this.parts.spool.replay({
            ...record,
            requireNewerThanRow: true,
            replayRowReceivedAt:
              rowStamps.get(this.parts.aliases.resolve(record.paneKey)) ??
              rowStamps.get(record.paneKey)
          })
        }
      })
    } catch (error) {
      // Why quiet on an interruption: a toggle or restart re-runs the drain, and the file is intact.
      if (current()) {
        console.warn('[agent-hooks] status hook spool drain failed', error)
      }
    }
  }

  /** Pane arrival stamps as they stood when the drain started, under both key spellings. */
  private captureStatusRowStamps(): Map<string, number> {
    const stamps = new Map<string, number>()
    for (const [paneKey, row] of this.parts.rows.state.lastStatusByPaneKey) {
      const stamp = statusRowReceivedAt(row)
      if (stamp === undefined) {
        continue
      }
      stamps.set(paneKey, stamp)
      stamps.set(this.parts.aliases.resolve(paneKey), stamp)
    }
    return stamps
  }

  private drainSpool(
    endpointDir: string,
    current: () => boolean,
    replayedPaneKeys: Set<string>
  ): Promise<unknown> {
    // Why: records replay in order, so a per-record allowance would add up across panes.
    const answerBy = hookRootAnswerDeadline()
    return drainAgentHookSpoolAsync({
      endpointDir,
      getPersistedLaunchTokenHash: (paneKey) =>
        this.parts.launchAuthority.tokenHashes.get(this.parts.aliases.resolve(paneKey)),
      ingest: async (record: SpoolRecord) => {
        if (!current()) {
          throw new Error('Status hook spool replay interrupted')
        }
        await this.parts.spool.replay(record, answerBy)
        replayedPaneKeys.add(this.parts.aliases.resolve(record.paneKey))
      }
    })
  }
}

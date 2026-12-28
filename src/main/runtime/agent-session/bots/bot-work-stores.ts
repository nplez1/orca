import type { BotSessionHooks } from '../../../bots/turns/bot-turn-ended'
import type { BotController } from '../../../bots/core/bot-controller'
import { BotsDbWorkerClient } from '../../../bots/db-worker/bots-db-worker-client'
import { runtimeBotItems } from '../../../bots/items/runtime-bot-items'
import { journaledItemsNotice } from '../../../bots/soul-memory/bot-memory-journal-runtime'
import type { BotWorkRecord } from '../../../bots/work/bot-work-record'
import { runtimeBotWork, type BotWorkRuntime } from '../../../bots/work/bot-work-runtime'
import { botWorkStoreFile, type BotWorkRemote } from '../../../bots/work/bot-work-ops'
import type { BotHomeLineage } from '../../../bots/bot-work-pr-branch'
import { getProfileUserDataPath } from '../../../orca-profiles/profile-storage-paths'
import type { BotChangeScope } from '#shared/bots/core/bot-change-scope'
import type { RuntimeBotsDeps } from '../runtime-bots-contract'

/** What the bots did and are doing: their work, their items and the journal of closed ones. */
export class BotWorkStores {
  readonly botWork: BotWorkRecord
  readonly botItems: ReturnType<typeof runtimeBotItems>
  readonly workRuntime: BotWorkRuntime & BotHomeLineage
  private readonly db: BotsDbWorkerClient
  private readonly journal: ReturnType<typeof journaledItemsNotice>

  constructor(
    deps: RuntimeBotsDeps,
    readonly bots: BotController,
    botSessions: () => BotSessionHooks,
    changed: (scope: BotChangeScope) => void
  ) {
    // The runtime's one bots DB worker: every bot store's SQL runs in it, off this thread.
    const db = new BotsDbWorkerClient()
    this.db = db
    const workRuntime = botWorkRuntime(deps, bots)
    this.workRuntime = workRuntime
    this.botWork = runtimeBotWork(workRuntime, db)
    // Reads `botItems` only once items change.
    this.journal = journaledItemsNotice(this, changed)
    this.botItems = runtimeBotItems({
      db,
      workRuntime,
      bots: () => bots.list(),
      store: () => deps.host.store,
      notify: (scope) => this.journal(scope),
      announcedQuestions: deps.events.mobileNotifications,
      sendMail: (mail) => botSessions().sendItemMail(mail),
      orchestrationDb: () => deps.orchestration.getExistingOrchestrationDb()
    })
  }

  /** This profile's work rows, read in the bots DB worker that holds them. */
  workStore(): BotWorkRemote {
    return this.db.work(botWorkStoreFile(getProfileUserDataPath()))
  }

  /** Sends the item mail a restart left owed and journals what closed while Orca was off. */
  catchUp(): void {
    this.botItems.startRecovery()
    this.journal.catchUp()
  }

  /** The Dispatches an item still needs, so cleanup keeps their workers. */
  readonly dispatchHolds = {
    writeRevision: () => this.botItems.itemWrites.value,
    readHeldDispatches: async (dispatchIds: readonly string[]) => {
      try {
        const store = await this.botItems.existingStore(false)
        if (!store) {
          return new Set<string>()
        }
        const holds = await store.activeCleanupHolds({
          dispatches: dispatchIds,
          prs: [],
          automations: []
        })
        return holds.verified ? new Set(holds.dispatches) : ('unverified' as const)
      } catch {
        return 'unverified' as const
      }
    }
  }
}

/** What the work record reads: orchestration, worktrees and the conversation store. */
function botWorkRuntime(
  { host, orchestration, catalog, agents, chatHost, projects }: RuntimeBotsDeps,
  bots: BotController
): BotWorkRuntime & BotHomeLineage {
  return {
    getOrchestrationDb: () => orchestration.getOrchestrationDb(),
    resolveOrchestrationWorkerServer: (selector) =>
      orchestration.resolveOrchestrationWorkerServer(selector),
    callOrchestrationWorkerServer: (...args) =>
      orchestration.callOrchestrationWorkerServer(...args),
    getOrchestrationFleetAgentStatusSnapshot: (...args) =>
      orchestration.getOrchestrationFleetAgentStatusSnapshot(...args),
    ensureStructuredAgentSessionHost: () => chatHost().ensureStructuredAgentSessionHost(),
    getAgentStatusSnapshotFn: () => host.inputs.getAgentStatusSnapshot?.() ?? [],
    showManagedTerminalWorkspace: (...args) => catalog.showManagedTerminalWorkspace(...args),
    linkStore: () => host.store,
    bots: { list: () => bots.list() },
    listWorkspaceLineage: () => projects().worktreeLineage.listWorkspaceLineage(),
    parts: { agents }
  } satisfies BotWorkRuntime & BotHomeLineage
}

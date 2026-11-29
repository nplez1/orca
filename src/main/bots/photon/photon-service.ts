// The channel's public surface: connect once, create a bot, add and release a member, let a bot go, and
// the two things that happen on their own — a stream that follows each bot's project, and a reply at the
// end of a finished turn. Nothing here needs a stored key: a key handed over for one call is held in
// memory for the session, so the opt-in toggle is a convenience rather than a prerequisite. A bot whose
// record says `released` is a tombstone — its numbers and key are gone, and the only thing left to do
// with it is delete the project — so it starts no stream and answers no messages.
import type { PhotonApi } from './photon-api'
import { PhotonApiError } from './photon-api'
import type { PhotonCursorStore } from './photon-cursor'
import type { PhotonInbound } from './photon-inbound'
import { normalisePhotonHandle } from './photon-inbound'
import { replayPhotonBot } from './photon-inbox-replay'
import type { PhotonInbox } from './photon-inbox'
import type { PhotonOutbox } from './photon-outbox'
import type { PhotonProvisioner, ProvisionOutcome } from './photon-provisioning'
import type { PhotonSendOutcome, PhotonSendPath } from './photon-send'
import {
  requirePhotonAccount,
  requirePhotonLiveProvisionedRecord,
  requirePhotonLiveRecord,
  requirePhotonProjectCredential,
  requirePhotonProvisionedRecord,
  requirePhotonRecord
} from './photon-credentials'
import type { PhotonStreamStatus } from './photon-stream'
import type { PhotonStreams } from './photon-streams'
import type { PhotonSpectrumSecretRejection } from '../../../shared/rpc-contract/bots-photon-params'
import {
  assertPhotonBotHasNoSpectrumChannel,
  connectPhotonSpectrum,
  photonSendCredential,
  startPhotonChannels,
  type PhotonSpectrumConnectResult,
  type PhotonSpectrumProjectProbe
} from './photon-credential-modes'
import type { PhotonSpectrumChannels } from './photon-spectrum-channels'
import type { PhotonSpectrumSecrets } from './photon-spectrum-secrets'
import { photonConnectorRow, type PhotonBotConnectorRow } from './photon-runtime'
import { assertPhotonKeyCanBeStored, photonCanSealSecrets as photonSeals } from './photon-secrets'
import type { PhotonStore } from './photon-store'
import { deletePhotonBot, releasePhotonBot } from './photon-release-actions'
import type {
  PhotonTeardown,
  PhotonProjectDeletionOutcome,
  PhotonReleaseOutcome
} from './photon-teardown'
import type { PhotonThreadMap } from './photon-thread-map'
import { photonTurnResultText } from './photon-turn-result'

export type PhotonServiceDeps = {
  store: PhotonStore
  api: PhotonApi
  inbox: PhotonInbox
  cursors: PhotonCursorStore
  threads: PhotonThreadMap
  outbox: PhotonOutbox
  provisioner: PhotonProvisioner
  teardown: PhotonTeardown
  inbound: PhotonInbound
  sendPath: PhotonSendPath
  /** The streams and the tick that keeps them honest. */
  streams: PhotonStreams
  /** The channels for bots that answer on a Spectrum project the owner already had, and their secrets. */
  spectrum: PhotonSpectrumChannels
  spectrumSecrets: PhotonSpectrumSecrets
  /** Injected so a test proves the refusal paths without a network; production reads the project. */
  probeSpectrum?: PhotonSpectrumProjectProbe
}

export type PhotonConnectResult = {
  organizationId: string
  /** Whether the account key was kept, which is the owner's choice and not a default. */
  stored: boolean
  /** Whether this host can seal a key it keeps; a `false` here is why storing is offered rather than
   *  assumed. */
  sealed: boolean
  message: string
}

export type PhotonMemberResult = { handle: string; phoneNumber: string; assignmentId: string }

export class PhotonService {
  constructor(private readonly deps: PhotonServiceDeps) {}

  /** Connect once: the account service key, its organization, and the owner's choice about keeping it.
   *  The key works for this session either way — a toggle that had to be on before anything ran would
   *  make "off" mean "broken". */
  async connect(input: {
    organizationId: string
    accountKey: string
    storesKey: boolean
  }): Promise<PhotonConnectResult> {
    assertPhotonKeyCanBeStored(input.storesKey)
    await this.deps.store.saveAccount(
      { organizationId: input.organizationId, storesKey: input.storesKey },
      input.accountKey
    )
    return {
      organizationId: input.organizationId,
      stored: input.storesKey,
      sealed: photonSeals(),
      message: input.storesKey
        ? 'Photon is connected and the account key is stored, so new bots need no further pasting.'
        : 'Photon is connected for this session only. The account key was not stored, so Orca will ask for it again after a restart.'
    }
  }

  /** Takes the account key for one call without storing anything, which is how a client that did not
   *  connect this session still creates a bot. */
  holdAccountKey(accountKey: string): void {
    this.deps.store.holdAccountKeyForSession(accountKey)
  }

  /** Connects a bot to a Spectrum project the owner already has. See `connectPhotonSpectrum` for the
   *  three refusals and what it writes. */
  async connectSpectrum(input: {
    botId: string
    projectId: string
    projectSecret: string
    storesSecret: boolean
  }): Promise<PhotonSpectrumConnectResult> {
    return connectPhotonSpectrum(this.deps, input)
  }

  /** Create a bot's project, mint its key, give it a number. Retryable end to end. */
  async createBot(input: {
    botId: string
    botName: string
    handle: string
    /** A key pasted for this call. Held for the session, never written unless the owner opted in. */
    accountKey?: string
  }): Promise<ProvisionOutcome> {
    if (input.accountKey) {
      this.holdAccountKey(input.accountKey)
    }
    await assertPhotonBotHasNoSpectrumChannel(this.deps, input.botId)
    const account = await requirePhotonAccount(this.deps.store)
    const outcome = await this.deps.provisioner.provision({
      botId: input.botId,
      botName: input.botName,
      handle: input.handle,
      account
    })
    // Fire-and-forget: a caller that provisioned a bot should not wait on its socket.
    void this.deps.streams.start(input.botId)
    return outcome
  }

  /** Add someone by creating their assignment — the same call that gives them the number. */
  async addMember(input: { botId: string; handle: string }): Promise<PhotonMemberResult> {
    const record = await requirePhotonLiveProvisionedRecord(this.deps.store, input.botId)
    const credential = await requirePhotonProjectCredential(this.deps.store, input.botId)
    const assignment = await this.deps.provisioner.assign({
      botId: input.botId,
      projectId: record.projectId,
      handle: input.handle,
      credential
    })
    // Merged inside the store's queue, not onto the record read before the network call: two `member.add`
    // calls in flight each write back a list they read, and one assignment is then lost from the local
    // mirror — after which that member's texts are dropped as unknown senders and nothing can recover
    // them.
    await this.deps.store.updateBot(input.botId, (current) => ({
      ...current,
      assignments: [
        ...current.assignments.filter(
          (entry) =>
            normalisePhotonHandle(entry.handle) !== normalisePhotonHandle(assignment.handle)
        ),
        {
          assignmentId: assignment.assignmentId,
          handle: assignment.handle,
          phoneNumber: assignment.phoneNumber
        }
      ]
    }))
    return {
      handle: assignment.handle,
      phoneNumber: assignment.phoneNumber,
      assignmentId: assignment.assignmentId
    }
  }

  /** Remove someone by releasing their number. Reversible: adding them again gives it back. */
  async releaseMember(input: { botId: string; handle: string }): Promise<{ released: boolean }> {
    const record = await requirePhotonLiveProvisionedRecord(this.deps.store, input.botId)
    const wanted = normalisePhotonHandle(input.handle)
    const assignment = record.assignments.find(
      (entry) => normalisePhotonHandle(entry.handle) === wanted
    )
    if (!assignment) {
      return { released: false }
    }
    const credential =
      (await this.deps.store.projectCredential(input.botId)) ??
      (await requirePhotonAccount(this.deps.store)).credential
    try {
      await this.deps.api.releaseAssignment(credential, record.projectId, assignment.assignmentId)
    } catch (error) {
      if (!(error instanceof PhotonApiError && error.isMissing)) {
        throw error
      }
    }
    await this.deps.store.updateBot(input.botId, (current) => ({
      ...current,
      assignments: current.assignments.filter(
        (entry) => entry.assignmentId !== assignment.assignmentId
      )
    }))
    return { released: true }
  }

  /** The owner's explicit release: it authenticates first, so a release that cannot reach the account
   *  writes no tombstone. See `releasePhotonBot` for what each credential mode releases. */
  async releaseBot(botId: string): Promise<PhotonReleaseOutcome> {
    return releasePhotonBot(this.deps, botId)
  }

  /** A bot being deleted, which must never survive as a live stream — key or no key. */
  async deleteBot(botId: string): Promise<PhotonReleaseOutcome> {
    return deletePhotonBot(this.deps, botId)
  }

  /** The one irreversible step, behind an explicit confirmation naming the slug that will be burned. */
  async deleteProject(input: {
    botId: string
    confirmSlug: string
  }): Promise<PhotonProjectDeletionOutcome> {
    // Validated before the stream is touched: a typo in the slug or a missing account key must not
    // leave the bot deaf until the next restart.
    const record = await requirePhotonProvisionedRecord(this.deps.store, input.botId, 'project')
    if (input.confirmSlug !== record.slug) {
      throw new Error(
        `Refusing to delete project ${record.projectId}: the confirmation names "${input.confirmSlug}" but its slug is "${record.slug}", and the slug can never be reused.`
      )
    }
    const account = (await requirePhotonAccount(this.deps.store)).credential
    this.deps.streams.stop(input.botId)
    const outcome = await this.deps.teardown.deleteProject({
      botId: input.botId,
      account,
      confirmSlug: input.confirmSlug
    })
    await this.deps.outbox.forget(input.botId)
    return outcome
  }

  /** Reads a half-finished saga back and finishes the record, which is what a crash leaves behind. Also
   *  the repair for a bot whose mirror of the provider's allowlist went stale. */
  async reconcile(botId: string): Promise<{ repaired: boolean; notes: string[] }> {
    await requirePhotonProvisionedRecord(this.deps.store, botId, 'channel')
    const account = await requirePhotonAccount(this.deps.store)
    const ownerHandle = (await this.deps.store.bot(botId))?.ownerHandle
    const outcome = await this.deps.provisioner.reconcile({
      botId,
      account,
      ...(ownerHandle ? { handle: ownerHandle } : {})
    })
    return { repaired: outcome.repaired, notes: outcome.notes }
  }

  /** This service's own store, which is the one that holds a session key never written to disk. */
  store(): PhotonStore {
    return this.deps.store
  }

  /** Whether this bot's Spectrum project secret is on this computer. False for an account-mode bot, which
   *  has a project key instead, and false for a secret the owner kept for the session only once Orca has
   *  restarted — a bot that answers nothing until it is pasted again. */
  async spectrumSecretPresent(botId: string): Promise<boolean> {
    return (await this.deps.spectrumSecrets.secret(botId)) !== null
  }

  /** Whether Spectrum refuses the secret this bot is stored with — rotated in its dashboard, revoked, or
   *  its project deleted — which is the one channel failure a paste repairs. Null when it does not: a
   *  transient failure never sets it, so a bot whose project is briefly unreachable still reads connected
   *  while it retries. */
  spectrumSecretRejected(botId: string): PhotonSpectrumSecretRejection | null {
    return this.deps.spectrum.secretRejected(botId)
  }

  /** The bot's record as `orca bot connectors` needs it: a bot with no number is not connected, unless it
   *  answers on a Spectrum project, where nobody texts a number Orca assigned because Orca assigned none.
   *  A Spectrum bot whose secret was session-only and is gone after a restart is not connected either, and
   *  saying it is would be a button that answers nothing. */
  async statusFor(botId: string): Promise<PhotonBotConnectorRow | null> {
    const row = await photonConnectorRow(this.deps.store, botId)
    if (row?.mode !== 'spectrum') {
      return row
    }
    return {
      ...row,
      secretMissing: !(await this.spectrumSecretPresent(botId)),
      secretRejected: this.spectrumSecretRejected(botId)
    }
  }

  /** Whether this bot has a channel at all, which is what a bot delete checks before releasing one. */
  async hasChannel(botId: string): Promise<boolean> {
    const held = await this.deps.store.bot(botId)
    return held !== null && (!held.released || held.assignments.length > 0)
  }

  /** Whether this chat is one the channel answers: the check a turn end makes before reading a journal. */
  async answersChat(botId: string, chatId: string): Promise<boolean> {
    return (await this.deps.threads.conversationFor(botId, chatId)) !== null
  }

  /** Follows every bot that has a channel and has not been released, and replays what Orca never dealt
   *  with. Both credential modes start here: a Spectrum project's channel is a stream too. */
  startStreams(): void {
    void startPhotonChannels(this.deps)
  }

  /** Replays one bot's held messages, for a bot that has just been resumed from a pause. */
  async releaseHeld(botId: string): Promise<void> {
    await replayPhotonBot(this.deps, botId)
  }

  /** The status a listing shows, or null when this bot has no stream. */
  streamStatus(botId: string): PhotonStreamStatus | null {
    return this.deps.streams.status(botId)
  }

  /** Whether this run is reading a bot's own Spectrum project, which is the only state that channel has. */
  spectrumRunning(botId: string): boolean {
    return this.deps.spectrum.running(botId)
  }

  /** The tick that keeps every channel honest: the streams own the clock, and they tick the Spectrum
   *  registry too, so both credential modes have one owner for restart and retry rather than a
   *  `healthTick()` nothing in production calls. */
  healthTick(): Promise<void> {
    return this.deps.streams.tick()
  }

  /** One send per finished turn, to the conversation that asked. The credential is what the HTTP client
   *  authenticates with, so a bot on a Spectrum project sends with its channel instead and passes none. */
  async sendTurnResult(input: {
    botId: string
    conversationId: string
    text: string
    turnId: string
  }): Promise<PhotonSendOutcome> {
    const record = await requirePhotonLiveRecord(this.deps.store, input.botId)
    return this.deps.sendPath.sendTurnResult({
      botId: input.botId,
      projectId: record.projectId,
      conversationId: input.conversationId,
      credential: await photonSendCredential(this.deps, record),
      text: input.text,
      turnId: input.turnId
    })
  }

  /** The conversation a chat answers, or null when this chat is not one the channel opened. */
  async conversationForChat(botId: string, chatId: string): Promise<string | null> {
    return this.deps.threads.conversationFor(botId, chatId)
  }

  /** Sends a finished chat turn's answer to the conversation that asked, if this chat is one this
   *  channel opened. Silent otherwise: a bot's ordinary chats post nowhere. */
  async sendChatTurnResult(input: {
    botId: string
    chatId: string
    turnId: string
    rows: Parameters<typeof photonTurnResultText>[0]
  }): Promise<PhotonSendOutcome | null> {
    const conversationId = await this.deps.threads.conversationFor(input.botId, input.chatId)
    if (!conversationId) {
      return null
    }
    const text = photonTurnResultText(input.rows, input.turnId)
    if (!text) {
      return null
    }
    return this.sendTurnResult({
      botId: input.botId,
      conversationId,
      text,
      turnId: input.turnId
    })
  }

  /** Retries everything waiting for one bot. Called by the health tick and by an explicit request. */
  async retryPending(botId: string): Promise<PhotonSendOutcome[]> {
    const record = await requirePhotonRecord(this.deps.store, botId)
    return this.deps.sendPath.retryPending(
      botId,
      (await photonSendCredential(this.deps, record)) ?? null
    )
  }
}

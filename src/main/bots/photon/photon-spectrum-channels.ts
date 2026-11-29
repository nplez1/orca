// One Spectrum channel per bot, and the tick that keeps them running. The same shape `PhotonStreams` has
// for the Socket.IO path, for the same reason: the channel is the only long-lived state this credential
// mode owns, so a stream that ended by itself is replaced rather than returned dead.
//
// What this does not share with `PhotonStreams` is the transport. A Spectrum project streams to this
// process over the SDK, so there is no Socket.IO socket and no server-side cursor to resume — the cursor
// here is this computer's own numbering, used only so a crash between the inbox write and the dispatch
// can be replayed in order. What it does share is the same inbound handler, the same inbox and the same
// outbox, which is what makes an inbound Spectrum message land in a bot's chat exactly as an inbound
// Socket.IO frame does.
import type { PhotonCursorStore } from './photon-cursor'
import type { PhotonInbound } from './photon-inbound'
import type { PhotonSendTransport } from './photon-send'
import {
  PhotonSpectrumChannel,
  type SpectrumAppFactory,
  type SpectrumApp
} from './photon-spectrum-channel'
import {
  probePhotonSpectrumProject,
  photonSpectrumSecretRejection
} from './photon-spectrum-project'
import type { PhotonSpectrumSecrets } from './photon-spectrum-secrets'
import type { PhotonStore } from './photon-store'
import type { PhotonSpectrumSecretRejection } from '../../../shared/rpc-contract/bots-photon-params'

/** A client opened for a channel that is not going to be kept: closed, and a failure to close it logged
 *  rather than thrown, because the caller is already reporting a channel it did not publish. */
async function stopQuietly(
  app: SpectrumApp,
  log: (message: string, ...rest: unknown[]) => void
): Promise<void> {
  await app.stop().catch((error: unknown) => {
    log('[photon] could not close an unclaimed Spectrum stream', error)
  })
}

/** The one thing this registry asks of the send path: retry what is queued for a bot. A Spectrum bot has
 *  no project key to pass, so the credential is deliberately absent from this slice. */
type PhotonSpectrumSendRetry = {
  retryPending(botId: string, credential: null): Promise<unknown>
}

/** The one thing this registry asks of the inbound adapter: take a message at a position, say how it went,
 *  and replay what Orca wrote down but never dealt with. A test gives it only that. */
type PhotonSpectrumInbound = {
  handle(input: Parameters<PhotonInbound['handle']>[0]): Promise<unknown>
  recover(input: { botId: string; projectId: string }): Promise<unknown>
}

/** The one thing it asks of the inbox: the highest position this project already holds, so numbering can
 *  continue after a restart instead of repeating. */
type PhotonSpectrumSeqSource = {
  highestSeq(projectId: string): Promise<number>
}

/** The only thing this registry asks of the project probe: does Spectrum still accept the pair this bot is
 *  stored with. Production is `probePhotonSpectrumProject`; a test answers without a network. */
type PhotonSpectrumSecretProbe = (input: {
  projectId: string
  projectSecret: string
}) => Promise<unknown>

/**
 * How often a reading channel's pair is confirmed again. The SDK's live stream reconnects for ever and never
 * ends with an error (`resumableOrderedStream` in `@spectrum-ts/core`), so a credential rotated under a bot
 * that is already reading produces no failure to catch: asking is the only way to see it. Five minutes
 * rather than every tick, because a set that works needs no confirmation a minute.
 */
const SPECTRUM_LIVE_CHECK_MS = 5 * 60_000

/** The least time between two probes for one bot, so a refused send and the retry sweep that follows it are
 *  one question to Spectrum rather than one per queued answer. Longer than the health tick on purpose: at a
 *  tick's length a bot whose answer cannot be placed would still probe every minute. */
const SPECTRUM_PROBE_GAP_MS = 2 * 60_000

export type PhotonSpectrumChannelsDeps = {
  store: PhotonStore
  cursors: PhotonCursorStore
  secrets: PhotonSpectrumSecrets
  inbound: PhotonSpectrumInbound
  /** Where the positions its own numbering hands out are already written. */
  inbox: PhotonSpectrumSeqSource
  sendPath: PhotonSpectrumSendRetry
  /** Opens the SDK for one bot. Production is `photonSpectrumApp`; a test supplies a fake. */
  createApp: SpectrumAppFactory
  /** Injected so a test proves a refusal without a network. */
  probeSecret?: PhotonSpectrumSecretProbe
  /** The clock the throttles read. Injected so a test does not wait five minutes for a check. */
  now?: () => number
  log?: (message: string, ...rest: unknown[]) => void
}

export class PhotonSpectrumChannels {
  private readonly channels = new Map<string, PhotonSpectrumChannel>()
  /** Bots something asked to stop while their start was still opening. The record forget that follows a
   *  release takes longer than a client does to open, so the record alone cannot say "do not publish". */
  private readonly stopped = new Set<string>()
  /** Bots whose stored pair Spectrum refused: the one channel state a retry cannot clear, because every
   *  restart would present the same rejected credential. Session-lived on purpose — a restart re-reads the
   *  record, opens the client again and records a refusal again, while a stored flag would outlive the
   *  paste that repaired it. */
  private readonly rejected = new Map<string, PhotonSpectrumSecretRejection>()
  /** Each bot's credential intent, bumped whenever a channel is opened or closed. A probe takes a round trip
   *  and a connect, a re-point or a release can land inside it, so this is what says the answer is stale. */
  private readonly intent = new Map<string, number>()
  /** When each bot was last asked, per question: a live channel on the slow clock above, and every other
   *  question after the gap above. */
  private readonly probedAt = new Map<string, number>()
  private readonly liveCheckedAt = new Map<string, number>()
  /** The probe in flight for one bot, so callers that meet the same failure share one answer. */
  private readonly probing = new Map<string, Promise<void>>()
  private readonly log: (message: string, ...rest: unknown[]) => void

  constructor(private readonly deps: PhotonSpectrumChannelsDeps) {
    this.log = deps.log ?? ((message, ...rest) => console.warn(message, ...rest))
  }

  /** Follows every bot whose record names an existing Spectrum project. A bot with none is skipped
   *  rather than reported: most bots have no channel of this kind. */
  async startAll(): Promise<void> {
    for (const record of await this.deps.store.bots()) {
      if (record.mode === 'spectrum' && !record.released) {
        await this.start(record.botId)
      }
    }
  }

  /** Starts one bot's channel, or returns the live one. Null when the bot has no Spectrum project, its
   *  secret cannot be opened here, or the SDK refused to start — all of which are reports, not throws:
   *  the record and the secret are real either way, and a connect that saved them did not fail. */
  async start(botId: string): Promise<PhotonSpectrumChannel | null> {
    // A start is an explicit request to read this bot's project, so it takes the bot off the stopped list;
    // a stop that arrives from here on is recorded again by `stop`, and checked before publishing.
    this.stopped.delete(botId)
    // And off the rejected list: this attempt is about to present the credential again, and a refusal it
    // meets is recorded fresh below. Nothing else clears this state by accident, because the tick does not
    // restart a rejected bot at all.
    this.rejected.delete(botId)
    // A new intent: a probe still in flight over the pair this start replaces must not land on it.
    this.enter(botId)
    const running = this.channels.get(botId)
    if (running?.live) {
      return running
    }
    // A channel whose stream ended still owns an SDK client, so it is closed before it is replaced
    // rather than dropped from the map while its socket is open.
    running?.stop()
    this.channels.delete(botId)
    const record = await this.deps.store.bot(botId)
    if (!record || record.mode !== 'spectrum' || record.released) {
      return null
    }
    const stored = await this.deps.secrets.secret(botId)
    if (!stored || stored.projectId !== record.projectId) {
      this.log('[photon] a Spectrum project secret is missing for bot', botId)
      return null
    }
    let app: SpectrumApp
    try {
      app = await this.deps.createApp({
        projectId: record.projectId,
        projectSecret: stored.secret
      })
    } catch (error) {
      this.log('[photon] could not open a Spectrum stream for bot', botId, error)
      // A pair Spectrum refused is not a stream failure to retry: it is the state this registry reports,
      // and the reason the tick stops restarting this bot until a new secret arrives. Asked fresh, because
      // a start is the strongest evidence there is that something about this credential is wrong.
      await this.noteRejection(botId, { fresh: true })
      return null
    }
    // The SDK opened while this was awaiting, and either a release ran or a reconnect re-pointed the bot.
    // Either way this client is not the one to keep: it was opened with credentials the record no longer
    // names, and it is closed instead of being published, because a channel nothing references is a socket
    // nothing can stop — not the tick, not a release, not quit. The stop is checked as well as the record:
    // forgetting a record is a write, so a release in progress has already stopped this bot by the time a
    // record it is still deleting reads as present.
    const settled = await this.deps.store.bot(botId)
    if (
      this.stopped.has(botId) ||
      !settled ||
      settled.mode !== 'spectrum' ||
      settled.released ||
      settled.projectId !== record.projectId
    ) {
      await stopQuietly(app, this.log)
      return null
    }
    const raced = this.channels.get(botId)
    if (raced?.live) {
      await stopQuietly(app, this.log)
      return raced
    }
    // A raced channel whose stream already ended still owns an SDK client, and publishing over it would
    // leave that client unreachable: closed here, for the same reason the entry at the top is.
    raced?.stop()
    const channel = new PhotonSpectrumChannel({
      botId,
      projectId: record.projectId,
      app,
      // Spectrum numbers nothing, so the position is this computer's: after both the last one it
      // checkpointed and the highest its inbox already holds, because a restart that reused one would
      // give two entries the same position and replay them out of order.
      startSeq: Math.max(
        await this.deps.cursors.read(record.projectId).catch(() => 0),
        await this.deps.inbox.highestSeq(record.projectId).catch(() => 0)
      ),
      onMessage: async (message, seq) => {
        await this.deps.inbound.handle({ botId, projectId: record.projectId, seq, message })
      },
      // A stream that ended wrong is followed by a restart on the tick, and if the pair is what failed that
      // restart presents the same credential. Classifying here stops it at the first refusal rather than
      // after a minute of retries that cannot work. The channel has already logged the error.
      onEnded: () => {
        void this.noteRejection(botId, { fresh: true })
      },
      log: this.log
    })
    channel.start()
    this.channels.set(botId, channel)
    // A pair Spectrum has just accepted at startup (`Spectrum()` reads the project before it opens) needs no
    // confirmation yet: the slow clock starts now rather than on the next tick.
    this.liveCheckedAt.set(botId, this.now())
    return channel
  }

  stop(botId: string): void {
    this.closeChannel(botId)
    // A release and a connect that is about to try a new pair both end the state rather than leaving it
    // behind: nothing is reading this bot any more, and the refusal describes a credential nobody holds.
    this.rejected.delete(botId)
  }

  /** Closes one bot's channel without touching the rejected state, which is what recording a refusal needs:
   *  the state outlives the client that caused it. */
  private closeChannel(botId: string): void {
    // Recorded as well as acted on: a client that finishes opening after this point belongs to a channel
    // the caller will never hear from again, so `start` closes it rather than publishing it.
    this.stopped.add(botId)
    this.channels.get(botId)?.stop()
    this.channels.delete(botId)
    // A probe in flight over this channel's pair answers a question nobody is asking any more, and the next
    // one starts its own clock rather than inheriting this one's.
    this.enter(botId)
    this.probedAt.delete(botId)
    this.liveCheckedAt.delete(botId)
  }

  /**
   * Whether Spectrum refused the secret this bot is stored with, and which refusal it was. Null is the
   * ordinary answer: the credential is accepted, or nothing here has asked it lately.
   */
  secretRejected(botId: string): PhotonSpectrumSecretRejection | null {
    return this.rejected.get(botId) ?? null
  }

  /**
   * Records that Spectrum will not accept this bot's pair, and closes the channel rather than leaving one
   * that sends nothing. The probe decides, not the failure: the SDK's stream reconnects for ever instead of
   * surfacing a refusal, and its errors name the transport rather than the credential — so the project read
   * is what answers, and a transient one (an unreachable host, a 500) must leave the bot retrying rather
   * than ask its owner to paste a secret that is still good.
   */
  private noteRejection(botId: string, options: { fresh?: boolean } = {}): Promise<void> {
    const running = this.probing.get(botId)
    if (running) {
      return running
    }
    const run = this.probeAndRecord(botId, options.fresh === true).finally(() => {
      this.probing.delete(botId)
    })
    this.probing.set(botId, run)
    return run
  }

  private async probeAndRecord(botId: string, fresh: boolean): Promise<void> {
    try {
      // A refused send and the retry sweep behind it are one question, not ten: a burst of them would
      // otherwise spend ten round trips under the one health tick every bot shares.
      const at = this.now()
      if (!fresh && at - (this.probedAt.get(botId) ?? 0) < SPECTRUM_PROBE_GAP_MS) {
        return
      }
      this.probedAt.set(botId, at)
      await this.recordRejection(botId)
    } catch (error) {
      // Never replaces the failure that asked: whatever went wrong reading the record or the secret must
      // not turn a refused send into a different error.
      this.log('[photon] could not check a Spectrum credential', error)
    }
  }

  private async recordRejection(botId: string): Promise<void> {
    const intent = this.intent.get(botId) ?? 0
    const pair = await this.pairFor(botId)
    if (!pair) {
      return
    }
    const probe = this.deps.probeSecret ?? probePhotonSpectrumProject
    let rejection: PhotonSpectrumSecretRejection | null
    try {
      await probe({ projectId: pair.projectId, projectSecret: pair.secret })
      rejection = null
    } catch (error) {
      rejection = photonSpectrumSecretRejection(error)
    }
    if (!rejection) {
      return
    }
    // The probe takes a round trip, and a connect, a re-point or a release can land inside it. Recording
    // that answer would leave a bot reading a good secret marked refused, with the tick refusing to restart
    // it — so the intent and the pair are both checked, because only the pair sees a new secret under one
    // unchanged intent.
    const current = await this.pairFor(botId)
    if (
      (this.intent.get(botId) ?? 0) !== intent ||
      !current ||
      current.projectId !== pair.projectId ||
      current.secret !== pair.secret
    ) {
      return
    }
    this.rejected.set(botId, rejection)
    this.log(
      '[photon] Spectrum refuses this bot’s project secret, so the channel waits for a new one',
      botId,
      rejection
    )
    this.closeChannel(botId)
  }

  /** The pair this bot reads with, or null when there is none to ask about: a missing secret is
   *  `secretMissing`'s state, and a secret for another project belongs to a connect in progress. */
  private async pairFor(botId: string): Promise<{ projectId: string; secret: string } | null> {
    const record = await this.deps.store.bot(botId)
    const stored = await this.deps.secrets.secret(botId).catch(() => null)
    if (!record || record.mode !== 'spectrum' || !stored || stored.projectId !== record.projectId) {
      return null
    }
    return { projectId: stored.projectId, secret: stored.secret }
  }

  /**
   * Re-confirms a reading bot's pair on the slow clock. The SDK's stream reconnects for ever without ending,
   * so a credential revoked under a bot that is already reading leaves a channel that looks live, reads
   * nothing and has nothing to send — the silence this state exists to end.
   */
  private async confirmLivePair(botId: string): Promise<void> {
    const at = this.now()
    if (at - (this.liveCheckedAt.get(botId) ?? 0) < SPECTRUM_LIVE_CHECK_MS) {
      return
    }
    this.liveCheckedAt.set(botId, at)
    await this.noteRejection(botId, { fresh: true })
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  /** Bumps one bot's credential intent, which is what makes a probe already in flight stale. */
  private enter(botId: string): void {
    this.intent.set(botId, (this.intent.get(botId) ?? 0) + 1)
  }

  /** Whether this run is reading this bot's project, which is what a status line shows. */
  running(botId: string): boolean {
    return this.channels.get(botId)?.live === true
  }

  /** Where a reply for this bot goes, or null when no channel is live — which the send path reports as a
   *  send that has not landed, keeping the answer queued rather than losing it. A channel whose stream
   *  ended holds a closed client, so handing it back would turn a queued answer into a failure. */
  transportFor(botId: string): PhotonSendTransport | null {
    const channel = this.channels.get(botId)
    if (!channel?.live) {
      return null
    }
    return {
      send: async (conversationId, text) => {
        try {
          await channel.send(conversationId, text)
        } catch (error) {
          // A send is the third place Spectrum can refuse the pair, and the one where the stream may still
          // look live. The answer stays queued either way; what this adds is the state its owner can act on.
          await this.noteRejection(botId)
          throw error
        }
      }
    }
  }

  /** Replaces a channel whose stream ended, replays what nothing dealt with, and retries what its bot
   *  could not send. The same promise the stream tick makes for an account-provisioned bot: a live
   *  channel is left alone, a dead one is restarted rather than reported, and a message Orca wrote down
   *  but never dispatched is not left waiting for a restart. Called by the one health tick, which the
   *  stream loop owns. */
  async tick(): Promise<void> {
    for (const record of await this.deps.store.bots()) {
      if (record.mode !== 'spectrum' || record.released) {
        continue
      }
      if (!this.rejected.has(record.botId)) {
        if (!this.channels.get(record.botId)?.live) {
          this.log('[photon] restarting a Spectrum stream that stopped', record.botId)
          this.stop(record.botId)
          await this.start(record.botId)
        } else {
          // Reading is not proof the credential still works: the SDK reconnects for ever rather than
          // failing, so a rotated secret leaves a live channel that reads nothing.
          await this.confirmLivePair(record.botId)
        }
      }
      // The SDK redelivers nothing, so an unhandled entry here is mail nobody would ever answer: the same
      // replay a restart makes, on the clock that already restarts and retries this mode.
      await this.deps.inbound
        .recover({ botId: record.botId, projectId: record.projectId })
        .catch((error: unknown) =>
          this.log('[photon] could not replay a Spectrum message nothing dealt with', error)
        )
      await this.deps.sendPath
        .retryPending(record.botId, null)
        .catch((error: unknown) =>
          this.log('[photon] could not retry a queued Spectrum answer', error)
        )
    }
  }
}

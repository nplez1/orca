// Building the channel's service for a runtime: the stores under this profile's user data, the client and
// stream, and the ask plumbing it borrows rather than reimplements. A bot's message becomes a turn
// through `startBotSession` and the bot's own chats, which is the same path an automation run uses — this
// is a channel adapter, not a second bot runtime.
import { randomUUID } from 'node:crypto'
import { io } from 'socket.io-client'
import type { Bot } from '../../../shared/bot-types'
import type { BotRequestPerson } from '../../../shared/bots/access/bot-acts-for'
import type {
  PhotonChannelStatus,
  PhotonSpectrumSecretRejection
} from '../../../shared/rpc-contract/bots-photon-params'
import { getAppEnvironment } from '../../../shared/app-lifecycle/app-environment'
import { runtimeBotChats, startBotSession } from '../chats/bot-chat-session'
import { runtimeChatHost } from '../../external-conversations/external-conversation-chat'
import { getStructuredAgentSessionHost } from '../../native-chat/agent-session-wire/host/structured-agent-session-registry'
import type { OrcaRuntimeService } from '../../runtime/orca-runtime'
import { PhotonApi } from './photon-api'
import { photonBotPeople } from './photon-bot-people'
import { PhotonCursorStore } from './photon-cursor'
import { PhotonInbound } from './photon-inbound'
import { PhotonInbox } from './photon-inbox'
import { PhotonOutbox } from './photon-outbox'
import { PhotonPrompts } from './photon-prompts'
import { PhotonProvisioner } from './photon-provisioning'
import { PhotonSendPath } from './photon-send'
import { PhotonService } from './photon-service'
import type { PhotonIoFactory } from './photon-stream'
import { photonCanSealSecrets } from './photon-secrets'
import { PhotonSpectrumChannels } from './photon-spectrum-channels'
import { photonSpectrumApp } from './photon-spectrum-channel'
import { PhotonSpectrumSecrets } from './photon-spectrum-secrets'
import { PhotonStore } from './photon-store'
import type { PhotonBotMode, PhotonBotRecord } from './photon-store-schema'
import { PhotonStreams } from './photon-streams'
import { PhotonTeardown } from './photon-teardown'
import { PhotonThreadMap } from './photon-thread-map'

/** Whoever a channel was built for: the runtime does, and a reply hook only has a bot roster. */
type PhotonChannelOwner = OrcaRuntimeService | { readonly bots?: unknown }

const channels = new WeakMap<PhotonChannelOwner, PhotonService>()

/** The channel built for this owner, or null when nothing built one.
 *  Lookup only: the full service needs the whole runtime, so it is built once where that exists, and every
 *  later caller asks for the instance rather than constructing a second set of stores. */
export function photonServiceOf(owner: PhotonChannelOwner): PhotonService | null {
  return channels.get(owner) ?? null
}

/** Socket.IO's own factory, narrowed to the slice the stream drives. */
const socketFactory: PhotonIoFactory = (url, options) => io(url, options)

function requireBot(runtime: OrcaRuntimeService, botId: string): Bot {
  const bot = runtime.bots.list().find((entry) => entry.id === botId)
  if (!bot) {
    throw new Error('That bot is gone.')
  }
  return bot
}

/** The service for a runtime, built once: its stores are file-backed and its streams long-lived. */
export function photonChannel(runtime: OrcaRuntimeService): PhotonService {
  const existing = photonServiceOf(runtime)
  if (existing) {
    return existing
  }
  const store = new PhotonStore(getAppEnvironment().getPath('userData'))
  const inbox = new PhotonInbox(store)
  const cursors = new PhotonCursorStore(store)
  const threads = new PhotonThreadMap(store)
  const outbox = new PhotonOutbox(store)
  const api = new PhotonApi()
  // Assigned once the service exists; the closures below only read it when a prompt or frame arrives.
  let built: PhotonService | null = null
  const prompts = new PhotonPrompts({
    store,
    threads,
    chats: runtimeChatHost(runtime),
    send: async (input) => {
      const service = built
      if (!service) {
        throw new Error('the Photon channel is not ready')
      }
      return service.sendTurnResult(input)
    }
  })
  const inbound = new PhotonInbound({
    inbox,
    cursors,
    threads,
    people: (botId) => photonBotPeople(store, botId),
    // A bot on the owner's own Spectrum project has no assignment list to mirror: the project decides
    // who reaches its lines, so anyone who did is a person the bot may answer.
    defaultPerson: async ({ botId, handle }) => {
      const record = await store.bot(botId)
      return record?.mode === 'spectrum' ? { name: handle, role: 'member' } : null
    },
    paused: (botId) => runtime.bots.list().find((entry) => entry.id === botId)?.paused === true,
    // Straight to the store: these are records about a bot, not channel state, and they are needed
    // before the service exists.
    noteUnknownSender: (botId) => store.noteUnknownSender(botId),
    noteParkedMessage: (botId, reason) => store.noteParkedMessage(botId, reason),
    startConversation: async ({ botId, text, person, title }) => {
      const bot = requireBot(runtime, botId)
      const sessionId = await startBotSession(runtime, bot, {
        message: { text, clientMessageId: randomUUID() },
        background: true,
        actsFor: { actsFor: [person] }
      })
      // The prompt is already in: a failed rename must not disown the conversation.
      await getStructuredAgentSessionHost()
        ?.mutations.setUserConversationName(sessionId, title, 'rename')
        .catch((error: unknown) => console.warn('[photon] could not name a conversation', error))
      return { chatId: sessionId }
    },
    sendToChat: async ({ botId, chatId, text, person }) => {
      // Who the conversation acts for is recorded per conversation, so a follow-up from someone other
      // than the person who opened it says *they* are asking rather than inheriting the opener's
      // authority.
      runtime
        .getOrchestrationDb()
        .botConversationActsFor.recordBotConversationActsFor(chatId, { actsFor: [person] })
      const delivered = await runtimeBotChats(runtime).sendToSession(botId, chatId, text)
      // A refused or rejected delivery is not a delivery. Marking it handled and advancing the cursor
      // would lose the owner's message silently, which is the opposite of what this channel promises.
      if (delivered.outcome.kind === 'refused') {
        throw new Error(delivered.outcome.refusal.message)
      }
      if (
        delivered.outcome.kind === 'sent' &&
        delivered.outcome.submission?.dispatchState === 'rejected'
      ) {
        throw new Error(
          delivered.outcome.submission.reason ?? "The bot's chat did not take the prompt."
        )
      }
    },
    answerPrompt: async ({ botId, conversationId, chatId, text, messageId, person }) => {
      const outcome = await prompts.answer(chatId, text)
      if (outcome.kind === 'none') {
        return null
      }
      if (outcome.kind === 'answered') {
        runtime
          .getOrchestrationDb()
          .botConversationActsFor.recordBotConversationActsFor(chatId, { actsFor: [person] })
      }
      const service = built
      if (service) {
        await service
          .sendTurnResult({
            botId,
            conversationId,
            text: outcome.kind === 'answered' ? `Selected: ${outcome.summary}` : outcome.message,
            turnId: `prompt-reply:${messageId}`
          })
          .catch((error: unknown) =>
            console.warn('[photon] could not confirm a prompt answer', error)
          )
      }
      return { promptId: outcome.promptId }
    },
    chatBound: ({ chatId }) => prompts.notifyChatBound(chatId)
  })

  const spectrumSecrets = new PhotonSpectrumSecrets(getAppEnvironment().getPath('userData'))
  const spectrum = new PhotonSpectrumChannels({
    store,
    cursors,
    secrets: spectrumSecrets,
    inbound,
    inbox,
    createApp: photonSpectrumApp,
    // Called only once the send path below exists, which is why this is a closure rather than the value.
    sendPath: { retryPending: (botId, credential) => sendPath.retryPending(botId, credential) }
  })
  const sendPath = new PhotonSendPath({
    api,
    outbox,
    threads,
    // A bot on an existing Spectrum project sends through its own channel, addressed by conversation id;
    // an account-provisioned bot has no entry here and keeps using the HTTP client with its project key.
    transport: (botId) => spectrum.transportFor(botId),
    noteUndelivered: (botId, reason) => store.noteUndeliveredAnswer(botId, reason)
  })
  const streams = new PhotonStreams({
    store,
    cursors,
    inbound,
    sendPath,
    io: socketFactory,
    // One clock for the whole channel: the streams own it, and they tick the Spectrum registry too, so a
    // bot on the owner's own project is restarted and retried like any other rather than never.
    peerChannels: spectrum,
    setTimer: (callback, ms) => {
      const handle = setTimeout(callback, ms)
      return { cancel: () => clearTimeout(handle) }
    }
  })
  const service = new PhotonService({
    store,
    api,
    inbox,
    cursors,
    threads,
    outbox,
    provisioner: new PhotonProvisioner({ api, store }),
    teardown: new PhotonTeardown({ api, store }),
    inbound,
    sendPath,
    streams,
    spectrum,
    spectrumSecrets
  })
  built = service
  channels.set(runtime, service)
  prompts.startWatching()
  return service
}

/** One row of the channel a bot has, as `orca bot connectors` and `bots.photon.status` read it. */
export type PhotonBotConnectorRow = {
  /** `spectrum` is a project the owner already had: Orca assigns no number there and Spectrum's own
   *  dashboard decides who reaches it, so a listing must not offer to add anyone. */
  mode: PhotonBotMode
  phoneNumber: string | null
  handles: string[]
  /** A bot on the owner's own project whose secret is not on this computer: session-only, and gone after
   *  a restart. It answers nothing until it is pasted again, so a listing must not say it is connected. */
  secretMissing?: boolean
  /** Spectrum refuses the secret this bot is stored with, which is also a paste to repair rather than a
   *  retry — a different one from `secretMissing`, and a different sentence: `refused` is a secret that is
   *  no longer accepted, `gone` a project Spectrum does not have. */
  secretRejected?: PhotonSpectrumSecretRejection | null
}

/** What `orca bot connectors` says about one bot's channel, or null when the channel has no complete
 *  number for it. A bot provisioned only through its project and key is not connected: it has no number,
 *  so nobody can text it. A bot on an existing Spectrum project is connected without one: Orca assigned
 *  no number, and the project's own lines are the channel. */
export async function photonConnectorRow(
  store: PhotonStore,
  botId: string
): Promise<PhotonBotConnectorRow | null> {
  const record = await store.bot(botId)
  if (!record || record.released) {
    return null
  }
  if (record.mode === 'spectrum') {
    return { mode: 'spectrum', phoneNumber: null, handles: [] }
  }
  if (record.completedThrough !== 'assignment') {
    return null
  }
  return {
    mode: 'account',
    phoneNumber: record.phoneNumber ?? null,
    handles: record.assignments.map((entry) => entry.handle)
  }
}

/** What a settings card or `orca bot connectors` shows, without opening a stream to find out. */
export async function photonChannelStatus(
  service: PhotonService,
  botIds: readonly string[]
): Promise<PhotonChannelStatus> {
  const store = service.store()
  const account = await store.account()
  const credential = await store.accountCredential()
  return {
    connected: account !== null && credential !== null,
    organizationId: account?.organizationId ?? null,
    accountKeyStored: account?.storesKey === true,
    accountKeySealed: photonCanSealSecrets(),
    bots: await Promise.all(
      (await store.bots()).map(async (record) => {
        const status = botIds.includes(record.botId) ? service.streamStatus(record.botId) : null
        return {
          botId: record.botId,
          mode: record.mode,
          slug: record.slug ?? null,
          projectId: record.projectId,
          phoneNumber: record.phoneNumber ?? null,
          handles: record.assignments.map((entry) => entry.handle),
          stream: channelWord(service, record, status),
          completedThrough: record.completedThrough ?? null,
          released: record.released,
          // A session-only secret is gone after a restart, and the card says so rather than offering a
          // channel that reads nothing.
          secretMissing:
            record.mode === 'spectrum'
              ? !(await service.spectrumSecretPresent(record.botId))
              : false,
          // Spectrum refused this bot's stored pair: the channel reads nothing until the project is
          // connected again, and a retry cannot change that.
          secretRejected:
            record.mode === 'spectrum' ? service.spectrumSecretRejected(record.botId) : null,
          unknownSenderCount: record.unknownSenderCount,
          parkedMessageCount: record.parkedMessageCount,
          lastParkedReason: record.lastParkedReason ?? null,
          undeliveredAnswerCount: record.undeliveredAnswerCount,
          lastUndeliveredReason: record.lastUndeliveredReason ?? null
        }
      })
    )
  }
}

/** A Spectrum channel is live or it is not: there is no socket to go deaf and no cursor a resume could
 *  fall behind, so the Socket.IO words for those two would be describing a stream it does not have. */
function channelWord(
  service: PhotonService,
  record: PhotonBotRecord,
  status: ReturnType<PhotonService['streamStatus']>
): PhotonChannelStatus['bots'][number]['stream'] {
  if (record.mode === 'spectrum') {
    return service.spectrumRunning(record.botId) ? 'live' : 'not started'
  }
  return streamWord(status, record.released)
}

function streamWord(
  status: ReturnType<PhotonService['streamStatus']>,
  released: boolean
): 'live' | 'deaf' | 'stopped' | 'not started' | 'released' {
  if (released) {
    return 'released'
  }
  if (!status) {
    return 'not started'
  }
  if (status.state === 'stopped') {
    return 'stopped'
  }
  // Connected but never subscribed is deaf, and saying "live" here would be the lie this channel is
  // most vulnerable to.
  return status.subscribed ? 'live' : 'deaf'
}

export type PhotonAskPerson = BotRequestPerson

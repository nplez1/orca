// Pending Orca prompts for Photon chats: announce each one when it is raised, and let the person who
// texted the bot answer it in the same conversation. The host stays the authority on whether a prompt
// exists, what a valid answer is, and whether the answer landed; this module only carries them across
// iMessage.
import type { AgentJournalRenderItem } from '../../../shared/agent-session/journal/agent-session-journal-types'
import {
  callerFor,
  envelope,
  watchChatNews,
  type ConversationChat,
  type ConversationChatHost
} from '../../external-conversations/external-conversation-chat'
import type { PhotonSendOutcome } from './photon-send'
import type { PhotonStore } from './photon-store'
import type { PhotonThreadMap } from './photon-thread-map'
import {
  formatPhotonPrompt,
  parsePhotonPromptReply,
  photonPromptFromItem
} from './photon-prompt-text'

export type PhotonPromptsDeps = {
  store: Pick<PhotonStore, 'bots'>
  threads: Pick<PhotonThreadMap, 'conversationFor'>
  chats: ConversationChatHost
  send: (input: {
    botId: string
    conversationId: string
    text: string
    turnId: string
  }) => Promise<PhotonSendOutcome>
  log?: (message: string, ...rest: unknown[]) => void
}

export type PhotonPromptAnswerOutcome =
  | { kind: 'none' }
  | { kind: 'answered'; promptId: string; summary: string }
  | { kind: 'rejected'; promptId: string; message: string }

function refusalMessage(code: string): string {
  return code === 'agent_session_item_revision_stale' || code === 'agent_session_already_resolved'
    ? 'That prompt is no longer pending.'
    : 'That answer could not be delivered; open Orca to finish it.'
}

export class PhotonPrompts {
  private readonly log: (message: string, ...rest: unknown[]) => void
  private readonly posted = new Set<string>()
  private readonly posting = new Map<string, Promise<void>>()
  private unwatch: (() => void) | null = null

  constructor(private readonly deps: PhotonPromptsDeps) {
    this.log = deps.log ?? ((message, ...rest) => console.warn(message, ...rest))
  }

  private keyOf(chatId: string, promptId: string): string {
    return `${chatId}:${promptId}`
  }

  /** The bot conversation this chat belongs to, if Photon opened it. */
  async conversationForChat(
    chatId: string
  ): Promise<{ botId: string; conversationId: string } | null> {
    for (const record of await this.deps.store.bots()) {
      const conversationId = await this.deps.threads.conversationFor(record.botId, chatId)
      if (conversationId) {
        return { botId: record.botId, conversationId }
      }
    }
    return null
  }

  private async pendingItems(
    sessionId: string
  ): Promise<{ chat: ConversationChat; items: AgentJournalRenderItem[] } | null> {
    const chat = this.deps.chats.current()
    if (!chat) {
      return null
    }
    try {
      const work = await chat.currentWork(sessionId)
      // A live read that answered "nothing pending" is authoritative; the published copy can lag and
      // would otherwise turn an ordinary message into a stale-prompt rejection.
      if (work) {
        return { chat, items: work.actionablePrompts() }
      }
    } catch (error) {
      this.log('[photon] could not read the chat’s pending prompt', error)
    }
    return { chat, items: chat.publishedWork(sessionId)?.actionablePrompts ?? [] }
  }

  /** Sends every pending prompt not yet posted for a Photon chat, once each. */
  async postPendingPrompt(chatId: string): Promise<boolean> {
    const conversation = await this.conversationForChat(chatId)
    if (!conversation) {
      return false
    }
    const pending = await this.pendingItems(chatId)
    if (!pending || pending.items.length === 0) {
      for (const key of this.posted) {
        if (key.startsWith(`${chatId}:`)) {
          this.posted.delete(key)
        }
      }
      return false
    }
    const live = new Set<string>()
    let postedAny = false
    let failure: unknown = null
    for (const item of pending.items) {
      const prompt = photonPromptFromItem(item)
      if (!prompt) {
        continue
      }
      const key = this.keyOf(chatId, prompt.promptId)
      live.add(key)
      if (this.posted.has(key)) {
        continue
      }
      this.posted.add(key)
      try {
        await this.deps.send({
          ...conversation,
          text: formatPhotonPrompt(prompt),
          turnId: `prompt:${prompt.promptId}:${prompt.revision}`
        })
        postedAny = true
      } catch (error) {
        this.posted.delete(key)
        failure ??= error
      }
    }
    for (const key of this.posted) {
      if (key.startsWith(`${chatId}:`) && !live.has(key)) {
        this.posted.delete(key)
      }
    }
    if (failure) {
      if (!postedAny) {
        throw failure
      }
      this.log('[photon] could not post one of the pending prompts', failure)
    }
    return postedAny
  }

  /** Watches prompts raised in native chats; one that belongs to a Photon chat goes to its conversation. */
  startWatching(): void {
    if (this.unwatch) {
      return
    }
    this.unwatch = watchChatNews(
      this.deps.chats,
      (news) => {
        if (news.kind === 'prompt') {
          this.schedulePost(news.sessionId)
        }
      },
      'photon-prompts',
      false
    )
  }

  stopWatching(): void {
    this.unwatch?.()
    this.unwatch = null
  }

  /** A conversation was just bound to its chat: a prompt raised while it was binding still gets posted. */
  notifyChatBound(chatId: string): void {
    this.schedulePost(chatId)
  }

  private schedulePost(chatId: string): void {
    const previous = this.posting.get(chatId) ?? Promise.resolve()
    const next = previous
      .then(() => this.postPendingPrompt(chatId))
      .then(
        () => undefined,
        (error: unknown) => this.log('[photon] could not post a pending prompt', error)
      )
    this.posting.set(chatId, next)
    void next.finally(() => {
      if (this.posting.get(chatId) === next) {
        this.posting.delete(chatId)
      }
    })
  }

  /** Reads a text reply as an answer to the chat's pending prompt, or says none is pending. */
  async answer(chatId: string, text: string): Promise<PhotonPromptAnswerOutcome> {
    const outcome = await this.answerCurrent(chatId, text)
    if (outcome.kind !== 'none') {
      this.schedulePost(chatId)
    }
    return outcome
  }

  private async answerCurrent(chatId: string, text: string): Promise<PhotonPromptAnswerOutcome> {
    const pending = await this.pendingItems(chatId)
    const item = pending?.items[0]
    if (!pending || !item) {
      return { kind: 'none' }
    }
    const { chat } = pending
    const prompt = photonPromptFromItem(item)
    if (!prompt) {
      return { kind: 'none' }
    }
    const key = this.keyOf(chatId, prompt.promptId)
    if (!this.posted.has(key)) {
      const posted = await this.postPendingPrompt(chatId).catch((error: unknown) => {
        this.log('[photon] could not post the pending prompt', error)
        return false
      })
      return {
        kind: 'rejected',
        promptId: item.itemId,
        message: posted
          ? 'I sent the question just now — reply again with your answer.'
          : 'That question could not be shown here; answer it in Orca.'
      }
    }
    const parsed = parsePhotonPromptReply(prompt, text)
    if (parsed.kind === 'invalid') {
      return { kind: 'rejected', promptId: item.itemId, message: parsed.message }
    }
    const target = { itemId: item.itemId, expectedRevision: item.revision }
    const caller = callerFor({ sessionId: chatId })
    if (parsed.kind === 'approval') {
      const fields = { ...target, optionId: parsed.optionId }
      const mutation = envelope(
        chat,
        { sessionId: chatId },
        'agentSession.respondTo:approval',
        fields
      )
      if (!mutation) {
        return {
          kind: 'rejected',
          promptId: item.itemId,
          message: 'That prompt could not be answered; open Orca to finish it.'
        }
      }
      try {
        const result = await chat.respondToPrompt(caller, {
          ...fields,
          kind: 'approval',
          envelope: mutation
        })
        return result.ok
          ? { kind: 'answered', promptId: item.itemId, summary: parsed.summary }
          : {
              kind: 'rejected',
              promptId: item.itemId,
              message: refusalMessage(result.refusal.code)
            }
      } catch {
        return {
          kind: 'rejected',
          promptId: item.itemId,
          message: 'That answer could not be delivered; open Orca to finish it.'
        }
      }
    }
    const fields = { ...target, answers: parsed.answers }
    const mutation = envelope(
      chat,
      { sessionId: chatId },
      'agentSession.respondTo:question',
      fields
    )
    if (!mutation) {
      return {
        kind: 'rejected',
        promptId: item.itemId,
        message: 'That prompt could not be answered; open Orca to finish it.'
      }
    }
    try {
      const result = await chat.respondToPrompt(caller, {
        ...fields,
        kind: 'question',
        envelope: mutation
      })
      return result.ok
        ? { kind: 'answered', promptId: item.itemId, summary: parsed.summary }
        : {
            kind: 'rejected',
            promptId: item.itemId,
            message: refusalMessage(result.refusal.code)
          }
    } catch {
      return {
        kind: 'rejected',
        promptId: item.itemId,
        message: 'That answer could not be delivered; open Orca to finish it.'
      }
    }
  }
}

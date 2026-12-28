// Pending Orca prompts for Photon chats: announce each one when it is raised, and let the person who
// texted the bot answer it in the same conversation. The host stays the authority on whether a prompt
// exists, what a valid answer is, and whether the answer landed; this module only carries them across
// iMessage.
import type { AgentJournalRenderItem } from '../../../shared/agent-session/journal/agent-session-journal-types'
import {
  watchChatNews,
  type ConversationChat,
  type ConversationChatHost
} from '../../external-conversations/external-conversation-chat'
import { answerPhotonPrompt, type PhotonPromptAnswerOutcome } from './photon-prompt-answer'
import type { PhotonSendOutcome } from './photon-send'
import type { PhotonStore } from './photon-store'
import type { PhotonThreadMap } from './photon-thread-map'
import { formatPhotonPrompt, photonPromptFromItem } from './photon-prompt-text'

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

export class PhotonPrompts {
  private readonly log: (message: string, ...rest: unknown[]) => void
  private readonly posted = new Set<string>()
  private readonly retired = new Set<string>()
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
  ): Promise<{ chat: ConversationChat; items: AgentJournalRenderItem[]; live: boolean } | null> {
    const chat = this.deps.chats.current()
    if (!chat) {
      return null
    }
    try {
      const work = await chat.currentWork(sessionId)
      // A live read that answered "nothing pending" is authoritative; the published copy can lag and
      // would otherwise turn an ordinary message into a stale-prompt rejection.
      if (work) {
        return { chat, items: work.actionablePrompts(), live: true }
      }
    } catch (error) {
      this.log('[photon] could not read the chat’s pending prompt', error)
    }
    return {
      chat,
      items: chat.publishedWork(sessionId)?.actionablePrompts ?? [],
      live: false
    }
  }

  /** The oldest pending prompt Photon can show, skipping one already answered from here. */
  private showable(
    chatId: string,
    items: readonly AgentJournalRenderItem[]
  ): {
    item: AgentJournalRenderItem
    prompt: NonNullable<ReturnType<typeof photonPromptFromItem>>
    key: string
  } | null {
    for (const item of items) {
      const prompt = photonPromptFromItem(item)
      if (!prompt) {
        continue
      }
      const key = this.keyOf(chatId, prompt.promptId)
      if (this.retired.has(key)) {
        continue
      }
      return { item, prompt, key }
    }
    return null
  }

  private prune(chatId: string, items: readonly AgentJournalRenderItem[], live: boolean): void {
    if (!live) {
      return
    }
    const liveKeys = new Set<string>()
    for (const item of items) {
      const prompt = photonPromptFromItem(item)
      if (prompt) {
        liveKeys.add(this.keyOf(chatId, prompt.promptId))
      }
    }
    for (const key of this.posted) {
      if (key.startsWith(`${chatId}:`) && !liveKeys.has(key)) {
        this.posted.delete(key)
      }
    }
    for (const key of this.retired) {
      if (key.startsWith(`${chatId}:`) && !liveKeys.has(key)) {
        this.retired.delete(key)
      }
    }
  }

  /** Sends the oldest unposted showable prompt; later prompts wait for this one to be answered. */
  async postPendingPrompt(chatId: string): Promise<boolean> {
    const conversation = await this.conversationForChat(chatId)
    if (!conversation) {
      return false
    }
    const pending = await this.pendingItems(chatId)
    if (!pending) {
      return false
    }
    this.prune(chatId, pending.items, pending.live)
    const next = this.showable(chatId, pending.items)
    if (!next || this.posted.has(next.key)) {
      return false
    }
    this.posted.add(next.key)
    try {
      await this.deps.send({
        ...conversation,
        text: formatPhotonPrompt(next.prompt),
        turnId: `prompt:${next.prompt.promptId}:${next.prompt.revision}`
      })
      return true
    } catch (error) {
      this.posted.delete(next.key)
      throw error
    }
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
      undefined,
      false,
      'photon-prompts'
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
    if (outcome.kind === 'answered') {
      this.retired.add(this.keyOf(chatId, outcome.promptId))
    }
    if (outcome.kind !== 'none') {
      this.schedulePost(chatId)
    }
    return outcome
  }

  private async answerCurrent(chatId: string, text: string): Promise<PhotonPromptAnswerOutcome> {
    // Let a prompt post in flight settle before deciding whether the person has seen it.
    await this.posting.get(chatId)
    const pending = await this.pendingItems(chatId)
    if (!pending) {
      return { kind: 'none' }
    }
    const next = this.showable(chatId, pending.items)
    if (!next) {
      return { kind: 'none' }
    }
    const { item, prompt, key } = next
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
    return answerPhotonPrompt({
      chat: pending.chat,
      chatId,
      item,
      prompt,
      text,
      onStale: () => this.retired.add(key)
    })
  }
}

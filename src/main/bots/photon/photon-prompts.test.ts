import { describe, expect, it, vi } from 'vitest'
import type { AgentJournalRenderItem } from '../../../shared/agent-session/journal/agent-session-journal-types'
import type {
  ConversationChat,
  ConversationChatHost
} from '../../external-conversations/external-conversation-chat'
import { PhotonPrompts } from './photon-prompts'
import type { PhotonStore } from './photon-store'
import type { PhotonThreadMap } from './photon-thread-map'

const pendingResolution = {
  state: 'pending',
  selectedOptionId: null,
  resolvedBy: null,
  resolvedAt: null
} as const

function pendingItem(): AgentJournalRenderItem {
  return {
    itemId: 'p1',
    revision: 2,
    sequence: 1,
    observedAt: 1,
    body: {
      kind: 'question',
      question: 'Which database?',
      options: [
        { id: 'pg', label: 'PostgreSQL' },
        { id: 'sq', label: 'SQLite' }
      ],
      freeTextQuestionId: 'q1',
      resolution: pendingResolution
    }
  }
}

function harness(options: { pending?: AgentJournalRenderItem[]; respondOk?: boolean } = {}) {
  const items = options.pending ?? [pendingItem()]
  const respondToPrompt = vi.fn(async () =>
    options.respondOk === false
      ? { ok: false as const, refusal: { code: 'agent_session_item_revision_stale' } }
      : { ok: true as const }
  )
  const subscribers: {
    id: string
    includePrompts?: boolean
    emit: (event: { type: 'prompt'; prompt: { sessionId: string; promptId: string } }) => void
  }[] = []
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: minimal ConversationChat stub with only what prompt handling reads.
  const chat = {
    deps: { store: { getConversation: () => ({ currentFence: 1 }) } },
    publishedWork: () => ({ actionablePrompts: items }),
    currentWork: async () => ({ actionablePrompts: () => items }),
    respondToPrompt,
    subscribeTurnCompletions: (subscriber: (typeof subscribers)[number]) => {
      subscribers.push(subscriber)
      return () => {}
    }
  } as unknown as ConversationChat
  const chats: ConversationChatHost = {
    current: () => chat,
    ensure: async () => chat,
    onChanged: () => () => {}
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: only the bot roster is read.
  const store = { bots: async () => [{ botId: 'b1' }] } as unknown as Pick<PhotonStore, 'bots'>
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: only the reverse lookup is read.
  const threads = {
    conversationFor: async (botId: string, chatId: string) =>
      botId === 'b1' && chatId === 'chat-1' ? 'conv-1' : null
  } as unknown as Pick<PhotonThreadMap, 'conversationFor'>
  const sent: { botId: string; conversationId: string; text: string; turnId: string }[] = []
  const prompts = new PhotonPrompts({
    store,
    threads,
    chats,
    send: async (input) => {
      sent.push(input)
      return { sent: true, entryId: 'e1', truncated: false }
    }
  })
  return { chat, prompts, respondToPrompt, sent, subscribers }
}

describe('Photon pending prompts', () => {
  it('posts a waiting question once, with numbered choices and a stable turn key', async () => {
    const { prompts, sent } = harness()
    expect(await prompts.postPendingPrompt('chat-1')).toBe(true)
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({
      botId: 'b1',
      conversationId: 'conv-1',
      turnId: 'prompt:p1:2'
    })
    expect(sent[0]!.text).toContain('Which database?')
    expect(sent[0]!.text).toContain('1. PostgreSQL')
    expect(sent[0]!.text).toContain('2. SQLite')
    expect(await prompts.postPendingPrompt('chat-1')).toBe(false)
    expect(sent).toHaveLength(1)
  })

  it('does not post for a chat Photon did not open', async () => {
    const { prompts, sent } = harness()
    expect(await prompts.postPendingPrompt('chat-unknown')).toBe(false)
    expect(sent).toEqual([])
  })

  it('answers the pending question by number through the host prompt response', async () => {
    const { prompts, respondToPrompt } = harness()
    expect(await prompts.answer('chat-1', '2')).toEqual({
      kind: 'answered',
      promptId: 'p1',
      summary: 'SQLite'
    })
    expect(respondToPrompt).toHaveBeenCalledWith(
      { callerKey: 'trusted-local:connector:chat-1' },
      expect.objectContaining({
        kind: 'question',
        itemId: 'p1',
        expectedRevision: 2,
        answers: [{ questionId: 'q1', optionIds: ['sq'] }]
      })
    )
  })

  it('returns none when no prompt is pending, so the text stays an ordinary message', async () => {
    const { prompts, respondToPrompt } = harness({ pending: [] })
    expect(await prompts.answer('chat-1', '2')).toEqual({ kind: 'none' })
    expect(respondToPrompt).not.toHaveBeenCalled()
  })

  it('rejects an answer the prompt cannot take without calling the host', async () => {
    const { prompts, respondToPrompt } = harness()
    expect(await prompts.answer('chat-1', '9')).toEqual({
      kind: 'rejected',
      promptId: 'p1',
      message: 'Choose a number from 1 to 2 for "Which database?".'
    })
    expect(respondToPrompt).not.toHaveBeenCalled()
  })

  it('reports a stale response as no longer pending', async () => {
    const { prompts } = harness({ respondOk: false })
    expect(await prompts.answer('chat-1', '1')).toEqual({
      kind: 'rejected',
      promptId: 'p1',
      message: 'That prompt is no longer pending.'
    })
  })

  it('watches prompt edges under its own subscriber id and posts to the Photon chat', async () => {
    const { prompts, sent, subscribers } = harness()
    prompts.startWatching()
    expect(subscribers).toHaveLength(1)
    expect(subscribers[0]!.id).toBe('photon-prompts')
    expect(subscribers[0]!.includePrompts).toBe(true)
    subscribers[0]!.emit({
      type: 'prompt',
      prompt: { sessionId: 'chat-1', promptId: 'p1' }
    })
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    prompts.stopWatching()
  })
})

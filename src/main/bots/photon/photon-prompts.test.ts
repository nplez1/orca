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

function pendingItem(itemId = 'p1'): AgentJournalRenderItem {
  return {
    itemId,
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

function approvalItem(itemId = 'p2'): AgentJournalRenderItem {
  return {
    itemId,
    revision: 1,
    sequence: 2,
    observedAt: 2,
    body: {
      kind: 'approval',
      title: 'Allow Bash?',
      displayName: 'Bash',
      detail: null,
      options: [
        { id: 'allow', label: 'Allow', intent: 'allow_once' },
        { id: 'deny', label: 'Deny', intent: 'reject_once' }
      ],
      resolution: pendingResolution
    }
  }
}

function harness(
  options: {
    pending?: AgentJournalRenderItem[]
    livePending?: AgentJournalRenderItem[]
    respondOk?: boolean
    sendFailures?: number
    sendGuard?: { wait: Promise<void>; started: () => void }
  } = {}
) {
  let published = options.pending ?? [pendingItem()]
  let live = options.livePending ?? published
  let sendFailures = options.sendFailures ?? 0
  let guarded = false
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
    publishedWork: () => ({ actionablePrompts: published }),
    currentWork: async () => ({ actionablePrompts: () => live }),
    mutations: { respondToPrompt, cancel: vi.fn() },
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
      if (options.sendGuard && !guarded) {
        guarded = true
        options.sendGuard.started()
        await options.sendGuard.wait
      }
      if (sendFailures > 0) {
        sendFailures -= 1
        throw new Error('socket down')
      }
      sent.push(input)
      return { sent: true, entryId: 'e1', truncated: false }
    }
  })
  return {
    chat,
    prompts,
    respondToPrompt,
    sent,
    subscribers,
    setPending: (next: AgentJournalRenderItem[]) => {
      published = next
      live = next
    }
  }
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

  it('posts one pending prompt at a time and the next after the first is answered', async () => {
    const { prompts, sent } = harness({ pending: [pendingItem('p1'), approvalItem('p2')] })
    expect(await prompts.postPendingPrompt('chat-1')).toBe(true)
    expect(sent.map((item) => item.turnId)).toEqual(['prompt:p1:2'])
    expect(await prompts.answer('chat-1', '2')).toMatchObject({
      kind: 'answered',
      promptId: 'p1'
    })
    await vi.waitFor(() => expect(sent).toHaveLength(2))
    expect(sent[1]!.turnId).toBe('prompt:p2:1')
    expect(sent[1]!.text).toContain('Approve Bash?')
  })

  it('does not post for a chat Photon did not open', async () => {
    const { prompts, sent } = harness()
    expect(await prompts.postPendingPrompt('chat-unknown')).toBe(false)
    expect(sent).toEqual([])
  })

  it('answers the pending question by number through the host prompt response', async () => {
    const { prompts, respondToPrompt } = harness()
    await prompts.postPendingPrompt('chat-1')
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

  it('answers a pending approval through the host prompt response', async () => {
    const { prompts, respondToPrompt } = harness({ pending: [approvalItem('p2')] })
    await prompts.postPendingPrompt('chat-1')
    expect(await prompts.answer('chat-1', '1')).toEqual({
      kind: 'answered',
      promptId: 'p2',
      summary: 'Allow'
    })
    expect(respondToPrompt).toHaveBeenCalledWith(
      { callerKey: 'trusted-local:connector:chat-1' },
      expect.objectContaining({ kind: 'approval', itemId: 'p2', optionId: 'allow' })
    )
  })

  it('does not answer a prompt the person has not been shown yet; posts it and asks again', async () => {
    const { prompts, respondToPrompt, sent } = harness()
    expect(await prompts.answer('chat-1', '2')).toEqual({
      kind: 'rejected',
      promptId: 'p1',
      message: 'I sent the question just now — reply again with your answer.'
    })
    expect(respondToPrompt).not.toHaveBeenCalled()
    expect(sent).toHaveLength(1)
    expect(await prompts.answer('chat-1', '2')).toMatchObject({
      kind: 'answered',
      promptId: 'p1'
    })
    expect(respondToPrompt).toHaveBeenCalledTimes(1)
  })

  it('posts a newly raised prompt through notifyChatBound', async () => {
    const { prompts, sent, setPending } = harness()
    await prompts.postPendingPrompt('chat-1')
    expect(sent.map((item) => item.turnId)).toEqual(['prompt:p1:2'])
    setPending([approvalItem('p2')])
    prompts.notifyChatBound('chat-1')
    await vi.waitFor(() => expect(sent).toHaveLength(2))
    expect(sent[1]!.turnId).toBe('prompt:p2:1')
  })

  it('waits for an in-flight prompt post before binding a reply to it', async () => {
    let release = (): void => {}
    const wait = new Promise<void>((resolve) => {
      release = resolve
    })
    let started = (): void => {}
    const began = new Promise<void>((resolve) => {
      started = resolve
    })
    const { prompts, sent, subscribers } = harness({ sendGuard: { wait, started } })
    prompts.startWatching()
    subscribers[0]!.emit({
      type: 'prompt',
      prompt: { sessionId: 'chat-1', promptId: 'p1' }
    })
    await began
    const answering = prompts.answer('chat-1', '2')
    release()
    expect(await answering).toMatchObject({ kind: 'answered', promptId: 'p1' })
    expect(sent).toHaveLength(1)
    prompts.stopWatching()
  })

  it('clears the posted mark when a send fails so the next attempt retries', async () => {
    const { prompts, sent } = harness({ sendFailures: 1 })
    await expect(prompts.postPendingPrompt('chat-1')).rejects.toThrow('socket down')
    expect(sent).toEqual([])
    expect(await prompts.postPendingPrompt('chat-1')).toBe(true)
    expect(sent).toHaveLength(1)
  })

  it('returns none when no prompt is pending, so the text stays an ordinary message', async () => {
    const { prompts, respondToPrompt } = harness({ pending: [] })
    expect(await prompts.answer('chat-1', '2')).toEqual({ kind: 'none' })
    expect(respondToPrompt).not.toHaveBeenCalled()
  })

  it('does not let a stale published prompt turn an ordinary message into a rejection', async () => {
    const { prompts, respondToPrompt, sent } = harness({
      pending: [pendingItem()],
      livePending: []
    })
    expect(await prompts.answer('chat-1', '2')).toEqual({ kind: 'none' })
    expect(respondToPrompt).not.toHaveBeenCalled()
    expect(sent).toEqual([])
  })

  it('rejects an answer the prompt cannot take without calling the host', async () => {
    const { prompts, respondToPrompt } = harness()
    await prompts.postPendingPrompt('chat-1')
    expect(await prompts.answer('chat-1', '9')).toEqual({
      kind: 'rejected',
      promptId: 'p1',
      message: 'Choose a number from 1 to 2 for "Which database?".'
    })
    expect(respondToPrompt).not.toHaveBeenCalled()
  })

  it('reports a stale response as no longer pending', async () => {
    const { prompts } = harness({ respondOk: false })
    await prompts.postPendingPrompt('chat-1')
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
    expect(subscribers[0]!.emit).toBeTypeOf('function')
    subscribers[0]!.emit({
      type: 'prompt',
      prompt: { sessionId: 'chat-1', promptId: 'p1' }
    })
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    prompts.stopWatching()
  })
})

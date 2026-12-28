// Submitting a parsed Photon reply to the native-chat host's prompt response.
import type { AgentJournalRenderItem } from '../../../shared/agent-session/journal/agent-session-journal-types'
import {
  callerFor,
  envelope,
  type ConversationChat
} from '../../external-conversations/external-conversation-chat'
import { parsePhotonPromptReply, type PhotonPrompt } from './photon-prompt-text'

export type PhotonPromptAnswerOutcome =
  | { kind: 'none' }
  | { kind: 'answered'; promptId: string; summary: string }
  | { kind: 'rejected'; promptId: string; message: string }

export function refusalMessage(code: string): string {
  return code === 'agent_session_item_revision_stale' || code === 'agent_session_already_resolved'
    ? 'That prompt is no longer pending.'
    : 'That answer could not be delivered; open Orca to finish it.'
}

export async function answerPhotonPrompt(input: {
  chat: ConversationChat
  chatId: string
  item: AgentJournalRenderItem
  prompt: PhotonPrompt
  text: string
  onStale: () => void
}): Promise<PhotonPromptAnswerOutcome> {
  const { chat, chatId, item, prompt, text, onStale } = input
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
      const result = await chat.mutations.respondToPrompt(caller, {
        ...fields,
        kind: 'approval',
        envelope: mutation
      })
      if (result.ok) {
        return { kind: 'answered', promptId: item.itemId, summary: parsed.summary }
      }
      if (refusalMessage(result.refusal.code) === 'That prompt is no longer pending.') {
        onStale()
      }
      return {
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
  const mutation = envelope(chat, { sessionId: chatId }, 'agentSession.respondTo:question', fields)
  if (!mutation) {
    return {
      kind: 'rejected',
      promptId: item.itemId,
      message: 'That prompt could not be answered; open Orca to finish it.'
    }
  }
  try {
    const result = await chat.mutations.respondToPrompt(caller, {
      ...fields,
      kind: 'question',
      envelope: mutation
    })
    if (result.ok) {
      return { kind: 'answered', promptId: item.itemId, summary: parsed.summary }
    }
    if (refusalMessage(result.refusal.code) === 'That prompt is no longer pending.') {
      onStale()
    }
    return {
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

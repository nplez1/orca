// A pending Orca prompt as an iMessage and a text reply as its answer. Photon has no buttons, so the
// question and its numbered choices go out as text and the reply is parsed here; the host still owns
// whether the answer is valid, and the broker sends only what the host's own validators accept.
import type {
  AgentJournalPromptOption,
  AgentJournalQuestion,
  AgentJournalRenderItem
} from '../../../shared/agent-session/journal/agent-session-journal-types'
import {
  agentSessionPromptQuestions,
  isValidAgentSessionQuestionAnswers,
  type AgentSessionQuestionAnswer
} from '../../../shared/agent-session/requests/prompts/agent-session-question-answer'
import { nativeChatQuestionOptionLabel } from '../../../shared/native-chat/input/questions/native-chat-question-option-label'
import { formatConnectorApprovalSummary } from '../../external-conversations/external-conversation-approval-summary'

export type PhotonPrompt =
  | {
      kind: 'approval'
      promptId: string
      revision: number
      tool: string
      summary?: string
      options: readonly AgentJournalPromptOption[]
    }
  | {
      kind: 'question'
      promptId: string
      revision: number
      questions: readonly AgentJournalQuestion[]
    }

export type PhotonPromptReply =
  | { kind: 'approval'; optionId: string; summary: string }
  | { kind: 'question'; answers: AgentSessionQuestionAnswer[]; summary: string }
  | { kind: 'invalid'; message: string }

/** The journal item as a prompt Photon can show, or null when this item is not answerable this way. */
export function photonPromptFromItem(item: AgentJournalRenderItem): PhotonPrompt | null {
  const body = item.body
  if (body.kind === 'approval') {
    const tool =
      body.displayName?.trim() || body.title?.trim() || body.toolName?.trim() || 'request'
    const summary = formatConnectorApprovalSummary(body, tool, { markdown: false })
    return {
      kind: 'approval',
      promptId: item.itemId,
      revision: item.revision,
      tool,
      ...(summary ? { summary } : {}),
      options: body.options
    }
  }
  if (body.kind === 'question') {
    const questions = agentSessionPromptQuestions(body)
    return questions.length > 0
      ? { kind: 'question', promptId: item.itemId, revision: item.revision, questions }
      : null
  }
  return null
}

const MAX_QUESTION_CHARS = 800
const MAX_DESCRIPTION_CHARS = 180

function clipText(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`
}

function optionLine(option: AgentJournalPromptOption, index: number): string {
  return `${index + 1}. ${option.label}${
    option.description ? ` — ${clipText(option.description, MAX_DESCRIPTION_CHARS)}` : ''
  }`
}

function questionInstruction(questions: readonly AgentJournalQuestion[]): string {
  if (questions.length > 1) {
    const listAllowed = questions.every(
      (question) => !question.multiSelect && question.options.length > 0
    )
    return listAllowed
      ? 'Reply with one line per question, or a comma-separated list in order (example: 1, 2).'
      : 'Reply with one line per question, in order.'
  }
  const question = questions[0]!
  if (question.options.length === 0) {
    return question.freeTextQuestionId
      ? 'Reply with your answer.'
      : 'This request can only be answered in Orca.'
  }
  const picks = question.multiSelect
    ? `Reply with numbers separated by commas (1-${question.options.length}) or the option labels.`
    : `Reply with a number (1-${question.options.length}) or the option label.`
  return question.freeTextQuestionId ? `${picks} You can also type your own answer.` : picks
}

export function formatPhotonPrompt(prompt: PhotonPrompt): string {
  if (prompt.kind === 'approval') {
    const lines = [`Approve ${prompt.tool}?`]
    if (prompt.summary) {
      lines.push('', prompt.summary)
    }
    if (prompt.options.length > 0) {
      lines.push('', ...prompt.options.map(optionLine))
      lines.push('', `Reply with a number (1-${prompt.options.length}) or the option label.`)
    }
    return lines.join('\n')
  }
  const { questions } = prompt
  const lines: string[] = []
  questions.forEach((question, index) => {
    if (index > 0) {
      lines.push('')
    }
    if (questions.length > 1) {
      lines.push(
        `Question ${index + 1} of ${questions.length}${question.header ? ` — ${question.header}` : ''}`
      )
    } else if (question.header) {
      lines.push(question.header)
    }
    lines.push(clipText(question.question, MAX_QUESTION_CHARS))
    if (question.options.length > 0) {
      lines.push(...question.options.map(optionLine))
    }
  })
  lines.push('', questionInstruction(questions))
  return lines.join('\n')
}

function invalid(message: string): PhotonPromptReply {
  return { kind: 'invalid', message }
}

function matchOption(
  options: readonly AgentJournalPromptOption[],
  token: string
): AgentJournalPromptOption | null {
  const trimmed = token.trim()
  if (!trimmed) {
    return null
  }
  const numeric = /^#?\s*(\d+)\s*[.)]?$/.exec(trimmed)
  if (numeric) {
    const index = Number(numeric[1]) - 1
    return index >= 0 && index < options.length ? (options[index] ?? null) : null
  }
  const wanted = trimmed.toLowerCase()
  return (
    options.find(
      (option) =>
        option.label.trim().toLowerCase() === wanted ||
        nativeChatQuestionOptionLabel(option.label).shown.trim().toLowerCase() === wanted
    ) ?? null
  )
}

function multiTokens(line: string): string[] {
  const comma = line
    .split(/[,;]+/)
    .map((part) => part.trim())
    .filter(Boolean)
  if (comma.length > 1) {
    return comma
  }
  const space = line.split(/\s+/).filter(Boolean)
  return space.length > 1 && space.every((part) => /^#?\d+[.)]?$/.test(part))
    ? space
    : [line.trim()]
}

type ParsedLine = { answer: { optionIds: string[]; other?: string } } | { error: string }

function parseQuestionLine(question: AgentJournalQuestion, line: string): ParsedLine {
  const options = question.options
  if (question.multiSelect) {
    const whole = matchOption(options, line)
    if (whole) {
      return { answer: { optionIds: [whole.id] } }
    }
    const tokens = multiTokens(line)
    const matches = tokens.map((token) => matchOption(options, token))
    if (tokens.length > 0 && matches.every((option) => option !== null)) {
      const picked = [...new Map(matches.map((option) => [option!.id, option!] as const)).values()]
      return { answer: { optionIds: picked.map((option) => option.id) } }
    }
    if (matches.some((option) => option !== null)) {
      return {
        error: `Choose "${question.question}" by numbers or exact labels, separated by commas.`
      }
    }
    if (question.freeTextQuestionId) {
      return { answer: { optionIds: [], other: line.trim() } }
    }
    return {
      error:
        options.length > 0
          ? `Reply with numbers from 1 to ${options.length} separated by commas, or the option labels.`
          : 'Reply with your answer.'
    }
  }
  const option = matchOption(options, line)
  if (option) {
    return { answer: { optionIds: [option.id] } }
  }
  const numeric = /^#?\s*(\d+)\s*[.)]?$/.exec(line.trim())
  if (numeric && options.length > 0) {
    return { error: `Choose a number from 1 to ${options.length} for "${question.question}".` }
  }
  if (options.length > 0 && /^\s*\d+\s*[,;/]\s*\d+/.test(line)) {
    return { error: `Question "${question.question}" takes one choice.` }
  }
  if (question.freeTextQuestionId) {
    return { answer: { optionIds: [], other: line.trim() } }
  }
  return {
    error:
      options.length > 0
        ? `Reply with a number from 1 to ${options.length} or the option label.`
        : 'This question can only be answered in Orca.'
  }
}

function summarizeAnswers(
  questions: readonly AgentJournalQuestion[],
  answers: readonly AgentSessionQuestionAnswer[]
): string {
  return answers
    .map((answer, index) => {
      const question = questions[index]!
      const picked = answer.optionIds.map(
        (id) => question.options.find((option) => option.id === id)?.label ?? id
      )
      const parts = [...picked, ...(answer.other !== undefined ? [answer.other] : [])]
      const text = parts.length > 0 ? parts.join(', ') : 'skipped'
      return questions.length > 1 ? `${index + 1}: ${text}` : text
    })
    .join('; ')
}

/** Reads a Photon reply as an answer, or explains what shape the reply needs. */
export function parsePhotonPromptReply(prompt: PhotonPrompt, input: string): PhotonPromptReply {
  const text = input.replace(/\r\n?/g, '\n').trim()
  if (!text) {
    return invalid('Reply with a choice.')
  }
  if (prompt.kind === 'approval') {
    if (prompt.options.length === 0) {
      return invalid('This approval has no choices; answer it in Orca.')
    }
    const option = matchOption(prompt.options, text)
    return option
      ? { kind: 'approval', optionId: option.id, summary: option.label }
      : invalid(`Reply with a number (1-${prompt.options.length}) or an option label.`)
  }
  const { questions } = prompt
  if (questions.length === 0) {
    return invalid('This request has no answerable question; answer it in Orca.')
  }
  if (questions.length === 1) {
    const question = questions[0]!
    const parsed = parseQuestionLine(question, text)
    if ('error' in parsed) {
      return invalid(parsed.error)
    }
    const answers: AgentSessionQuestionAnswer[] = [{ questionId: question.id, ...parsed.answer }]
    return isValidAgentSessionQuestionAnswers(questions, answers)
      ? { kind: 'question', answers, summary: summarizeAnswers(questions, answers) }
      : invalid('That answer is not valid for this question.')
  }
  let lines = text.split('\n').map((line) => line.trim())
  if (
    lines.length !== questions.length &&
    lines.length === 1 &&
    questions.every((question) => !question.multiSelect)
  ) {
    const parts = lines[0]!.split(/[,;]+/).map((part) => part.trim())
    const allChoices =
      parts.length === questions.length &&
      parts.every((part, index) => {
        const question = questions[index]!
        if (/^(?:skip|-)$/i.test(part)) {
          return question.skippable === true
        }
        return matchOption(question.options, part) !== null
      })
    if (allChoices) {
      lines = parts
    }
  }
  if (lines.length !== questions.length) {
    return invalid(`Reply with one line per question — ${questions.length} lines, in order.`)
  }
  const answers: AgentSessionQuestionAnswer[] = []
  for (let index = 0; index < questions.length; index += 1) {
    const question = questions[index]!
    const line = lines[index]!.replace(
      new RegExp(`^${index + 1}\\s*[.):\\-]\\s*(?=\\S)`),
      ''
    ).trim()
    if (!line || /^(?:skip|-)$/i.test(line)) {
      if (!question.skippable) {
        return invalid(`Question ${index + 1} needs an answer on line ${index + 1}.`)
      }
      answers.push({ questionId: question.id, optionIds: [] })
      continue
    }
    const parsed = parseQuestionLine(question, line)
    if ('error' in parsed) {
      return invalid(parsed.error)
    }
    answers.push({ questionId: question.id, ...parsed.answer })
  }
  return isValidAgentSessionQuestionAnswers(questions, answers)
    ? { kind: 'question', answers, summary: summarizeAnswers(questions, answers) }
    : invalid('Answer at least one question.')
}

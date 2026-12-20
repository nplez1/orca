import { describe, expect, it } from 'vitest'
import type {
  AgentJournalItemBody,
  AgentJournalQuestion,
  AgentJournalRenderItem
} from '../../../shared/agent-session/journal/agent-session-journal-types'
import {
  formatPhotonPrompt,
  parsePhotonPromptReply,
  photonPromptFromItem
} from './photon-prompt-text'

const pendingResolution = {
  state: 'pending',
  selectedOptionId: null,
  resolvedBy: null,
  resolvedAt: null
} as const

function item(body: AgentJournalItemBody): AgentJournalRenderItem {
  return { itemId: 'p1', revision: 2, sequence: 1, observedAt: 1, body }
}

type QuestionItemBody = Extract<AgentJournalItemBody, { kind: 'question' }>

function questionItem(over: Omit<Partial<QuestionItemBody>, 'kind'> = {}) {
  return item({
    kind: 'question',
    question: 'Which database?',
    options: [
      { id: 'pg', label: 'PostgreSQL', description: 'Relational' },
      { id: 'sq', label: 'SQLite (Recommended)', description: 'One file' }
    ],
    freeTextQuestionId: 'q1',
    resolution: pendingResolution,
    ...over
  })
}

function promptOf(body: AgentJournalItemBody) {
  const prompt = photonPromptFromItem(item(body))
  if (!prompt) {
    throw new Error('expected a prompt')
  }
  return prompt
}

describe('showing a pending prompt on Photon', () => {
  it('renders one choice question with numbered options and reply rules', () => {
    const prompt = promptOf(questionItem({ freeTextQuestionId: undefined }).body)
    expect(formatPhotonPrompt(prompt)).toBe(
      [
        'Which database?',
        '1. PostgreSQL — Relational',
        '2. SQLite (Recommended) — One file',
        '',
        'Reply with a number (1-2) or the option label.'
      ].join('\n')
    )
  })

  it('does not offer a comma list when a question is multi-select', () => {
    const questions: AgentJournalQuestion[] = [
      {
        id: 'q1',
        question: 'Which checks?',
        multiSelect: true,
        options: [
          { id: 'unit', label: 'Unit' },
          { id: 'lint', label: 'Lint' }
        ]
      },
      {
        id: 'q2',
        question: 'Which database?',
        multiSelect: false,
        options: [
          { id: 'pg', label: 'PostgreSQL' },
          { id: 'sq', label: 'SQLite' }
        ]
      }
    ]
    const text = formatPhotonPrompt(promptOf(questionItem({ questions }).body))
    expect(text).toContain('Reply with one line per question, in order.')
    expect(text).not.toContain('comma-separated list')
  })

  it('tells someone to use comma-separated numbers for a multi-select question', () => {
    const prompt = promptOf(
      questionItem({
        question: 'Which checks?',
        freeTextQuestionId: undefined,
        options: [
          { id: 'unit', label: 'Unit' },
          { id: 'lint', label: 'Lint' }
        ],
        questions: [
          {
            id: 'q1',
            question: 'Which checks?',
            multiSelect: true,
            options: [
              { id: 'unit', label: 'Unit' },
              { id: 'lint', label: 'Lint' }
            ]
          }
        ]
      }).body
    )
    expect(formatPhotonPrompt(prompt)).toContain(
      'Reply with numbers separated by commas (1-2) or the option labels.'
    )
  })

  it('renders every question of a multi-question prompt, one line per question', () => {
    const questions: AgentJournalQuestion[] = [
      {
        id: 'q1',
        question: 'Which database?',
        header: 'Database',
        multiSelect: false,
        options: [
          { id: 'pg', label: 'PostgreSQL' },
          { id: 'sq', label: 'SQLite' }
        ]
      },
      { id: 'q2', question: 'Anything else?', multiSelect: false, options: [] }
    ]
    const prompt = promptOf(questionItem({ questions }).body)
    const text = formatPhotonPrompt(prompt)
    expect(text).toContain('Question 1 of 2 — Database')
    expect(text).toContain('Question 2 of 2')
    expect(text).toContain('Reply with one line per question, in order.')
  })

  it('renders an approval with its options numbered', () => {
    const prompt = promptOf({
      kind: 'approval',
      title: 'Allow Bash?',
      displayName: 'Bash',
      detail: 'ls -la',
      options: [
        { id: 'allow', label: 'Allow', intent: 'allow_once' },
        { id: 'deny', label: 'Deny', intent: 'reject_once' }
      ],
      resolution: pendingResolution
    })
    const text = formatPhotonPrompt(prompt)
    expect(text).toContain('Approve Bash?')
    expect(text).toContain('1. Allow')
    expect(text).toContain('2. Deny')
    expect(text).toContain('Reply with a number (1-2) or the option label.')
  })
})

describe('reading a Photon answer', () => {
  it('accepts a choice number and a label, including the shown recommended label', () => {
    const prompt = promptOf(questionItem().body)
    expect(parsePhotonPromptReply(prompt, '1')).toEqual({
      kind: 'question',
      answers: [{ questionId: 'q1', optionIds: ['pg'] }],
      summary: 'PostgreSQL'
    })
    expect(parsePhotonPromptReply(prompt, 'sqlite')).toMatchObject({
      kind: 'question',
      answers: [{ questionId: 'q1', optionIds: ['sq'] }]
    })
    expect(parsePhotonPromptReply(prompt, 'PostgreSQL')).toMatchObject({
      kind: 'question',
      answers: [{ questionId: 'q1', optionIds: ['pg'] }]
    })
  })

  it('accepts typed text as the other answer when the question allows it', () => {
    const prompt = promptOf(questionItem().body)
    expect(parsePhotonPromptReply(prompt, 'use mysql instead')).toMatchObject({
      kind: 'question',
      answers: [{ questionId: 'q1', optionIds: [], other: 'use mysql instead' }],
      summary: 'use mysql instead'
    })
  })

  it('rejects an out-of-range number rather than treating it as text', () => {
    const prompt = promptOf(questionItem().body)
    expect(parsePhotonPromptReply(prompt, '9')).toEqual({
      kind: 'invalid',
      message: 'Choose a number from 1 to 2 for "Which database?".'
    })
  })

  it('reads comma-separated numbers for a multi-select question', () => {
    const questions: AgentJournalQuestion[] = [
      {
        id: 'q1',
        question: 'Which checks?',
        multiSelect: true,
        options: [
          { id: 'unit', label: 'Unit' },
          { id: 'lint', label: 'Lint' },
          { id: 'types', label: 'Types' }
        ]
      }
    ]
    const prompt = promptOf(questionItem({ questions }).body)
    expect(parsePhotonPromptReply(prompt, '1, 3')).toMatchObject({
      kind: 'question',
      answers: [{ questionId: 'q1', optionIds: ['unit', 'types'] }],
      summary: 'Unit, Types'
    })
  })

  it('answers an approval by number or label', () => {
    const prompt = promptOf({
      kind: 'approval',
      title: 'Allow Bash?',
      displayName: 'Bash',
      detail: null,
      options: [
        { id: 'allow', label: 'Allow', intent: 'allow_once' },
        { id: 'deny', label: 'Deny', intent: 'reject_once' }
      ],
      resolution: pendingResolution
    })
    expect(parsePhotonPromptReply(prompt, '1')).toEqual({
      kind: 'approval',
      optionId: 'allow',
      summary: 'Allow'
    })
    expect(parsePhotonPromptReply(prompt, 'Deny')).toEqual({
      kind: 'approval',
      optionId: 'deny',
      summary: 'Deny'
    })
  })

  it('answers multiple questions from one line per question, skipping a blank skippable one', () => {
    const questions: AgentJournalQuestion[] = [
      {
        id: 'q1',
        question: 'Which database?',
        multiSelect: false,
        options: [
          { id: 'pg', label: 'PostgreSQL' },
          { id: 'sq', label: 'SQLite' }
        ]
      },
      {
        id: 'q2',
        question: 'Anything else?',
        multiSelect: false,
        options: [],
        freeTextQuestionId: 'q2',
        skippable: true
      }
    ]
    const prompt = promptOf(questionItem({ questions }).body)
    expect(parsePhotonPromptReply(prompt, '2\nnote for the agent')).toMatchObject({
      kind: 'question',
      answers: [
        { questionId: 'q1', optionIds: ['sq'] },
        { questionId: 'q2', optionIds: [], other: 'note for the agent' }
      ],
      summary: '1: SQLite; 2: note for the agent'
    })
    expect(parsePhotonPromptReply(prompt, '2\nskip')).toMatchObject({
      kind: 'question',
      answers: [
        { questionId: 'q1', optionIds: ['sq'] },
        { questionId: 'q2', optionIds: [] }
      ],
      summary: '1: SQLite; 2: skipped'
    })
  })

  it('accepts a comma-separated choice list across option questions', () => {
    const questions: AgentJournalQuestion[] = [
      {
        id: 'q1',
        question: 'Which database?',
        multiSelect: false,
        options: [
          { id: 'pg', label: 'PostgreSQL' },
          { id: 'sq', label: 'SQLite' }
        ]
      },
      {
        id: 'q2',
        question: 'Which region?',
        multiSelect: false,
        options: [
          { id: 'us', label: 'US' },
          { id: 'eu', label: 'EU' }
        ]
      }
    ]
    const prompt = promptOf(questionItem({ questions }).body)
    expect(parsePhotonPromptReply(prompt, '2, 1')).toMatchObject({
      kind: 'question',
      answers: [
        { questionId: 'q1', optionIds: ['sq'] },
        { questionId: 'q2', optionIds: ['us'] }
      ]
    })
  })

  it('does not split a comma-bearing free-text reply across questions', () => {
    const questions: AgentJournalQuestion[] = [
      {
        id: 'q1',
        question: 'Anything else?',
        multiSelect: false,
        options: [],
        freeTextQuestionId: 'q1'
      },
      {
        id: 'q2',
        question: 'Any note?',
        multiSelect: false,
        options: [],
        freeTextQuestionId: 'q2',
        skippable: true
      }
    ]
    const prompt = promptOf(questionItem({ questions }).body)
    expect(parsePhotonPromptReply(prompt, 'Yes, go ahead')).toMatchObject({ kind: 'invalid' })
  })

  it('keeps a bare number prefix as the answer instead of stripping it away', () => {
    const questions: AgentJournalQuestion[] = [
      {
        id: 'q1',
        question: 'First?',
        multiSelect: false,
        options: [
          { id: 'a', label: 'A' },
          { id: 'b', label: 'B' }
        ]
      },
      {
        id: 'q2',
        question: 'Second?',
        multiSelect: false,
        options: [
          { id: 'c', label: 'C' },
          { id: 'd', label: 'D' }
        ]
      }
    ]
    const prompt = promptOf(questionItem({ questions }).body)
    expect(parsePhotonPromptReply(prompt, '1.\n2)')).toMatchObject({
      kind: 'question',
      answers: [
        { questionId: 'q1', optionIds: ['a'] },
        { questionId: 'q2', optionIds: ['d'] }
      ]
    })
  })

  it('matches a multi-select option label that contains a comma before splitting', () => {
    const questions: AgentJournalQuestion[] = [
      {
        id: 'q1',
        question: 'Proceed?',
        multiSelect: true,
        options: [{ id: 'yes', label: 'Yes, proceed' }]
      }
    ]
    const prompt = promptOf(questionItem({ questions }).body)
    expect(parsePhotonPromptReply(prompt, 'Yes, proceed')).toMatchObject({
      kind: 'question',
      answers: [{ questionId: 'q1', optionIds: ['yes'] }]
    })
  })
})

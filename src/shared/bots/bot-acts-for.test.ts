import { describe, expect, it } from 'vitest'
import {
  OWNER_ACTS_FOR,
  actsForOwner,
  opensHostTab,
  ownerAsPerson,
  threadActsFor,
  type BotRequestPerson
} from './bot-acts-for'
import { botHomeActsFor } from './bot-home-of'

const TEAMMATE = { accountId: 'acct-teammate' }
const bot = {
  shares: [
    {
      kind: 'account' as const,
      shareId: 'share-1',
      accountId: TEAMMATE.accountId,
      name: 'Teammate',
      email: 'teammate@example.com',
      addedAt: 1,
      acceptedAt: 2
    }
  ]
}
const teammateNewChat: BotRequestPerson = {
  kind: 'person',
  source: 'orca',
  userId: TEAMMATE.accountId,
  name: 'Teammate',
  workspaceId: null,
  role: 'member'
}
const slackAsker: BotRequestPerson = {
  kind: 'person',
  source: 'slack',
  userId: 'U1',
  workspaceId: 'T1',
  role: 'member'
}

describe('the owner as a person', () => {
  it('is still the owner every check reads, and names them where a surface can', () => {
    const owner = ownerAsPerson({ userId: 'nathanp', name: 'nathanp' })

    expect(owner).toMatchObject({ kind: 'person', source: 'local', role: 'owner' })
    expect(owner.name).toBe('nathanp')
    expect(actsForOwner([owner])).toBe(true)
    expect(threadActsFor([owner])).toBe('owner')
  })

  it('leaves a teammate a member, never the owner', () => {
    const teammate = { ...ownerAsPerson({ userId: 'sam' }), role: 'member' as const }

    expect(actsForOwner([teammate])).toBe(false)
    expect(actsForOwner([ownerAsPerson({ userId: 'nathanp' }), teammate])).toBe(false)
  })

  it('carries no name when the surface knows only an id', () => {
    expect(ownerAsPerson({ userId: 'nathanp' })).not.toHaveProperty('name')
  })
})

describe('opensHostTab', () => {
  it('opens no host tab for a chat a teammate started: their new chat or their Home', () => {
    expect(opensHostTab([teammateNewChat])).toBe(false)
    expect(opensHostTab(botHomeActsFor(bot, TEAMMATE))).toBe(false)
  })

  it('opens one for the owner’s chats, unrecorded ones, and requests from people elsewhere', () => {
    expect(opensHostTab(botHomeActsFor(bot, 'owner'))).toBe(true)
    expect(opensHostTab([...OWNER_ACTS_FOR])).toBe(true)
    expect(opensHostTab(undefined)).toBe(true)
    expect(opensHostTab([])).toBe(true)
    expect(opensHostTab([slackAsker])).toBe(true)
    expect(opensHostTab([teammateNewChat, { kind: 'owner' }])).toBe(true)
  })
})

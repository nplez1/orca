// A paused bot's mail waits and is handed over on resume: the pair of writes the CLI must get right,
// since a resume that never reaches the host leaves the bot's mail unread forever.
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RuntimeClient } from '../runtime/client'
import { BOT_LIFECYCLE_HANDLERS } from './bot-lifecycle'

afterEach(() => {
  vi.restoreAllMocks()
  for (const bot of bots) {
    bot.paused = false
    held[bot.id]!.length = 0
    delivered[bot.id]!.length = 0
  }
  writes.length = 0
})

type FakeBot = {
  id: string
  name: string
  agent: string
  folder: string
  paused: boolean
}

const scout: FakeBot = {
  id: 'bot-1',
  name: 'Scout',
  agent: 'claude',
  folder: 'scout',
  paused: false
}
const docs: FakeBot = { id: 'bot-2', name: 'Docs', agent: 'codex', folder: 'docs', paused: false }
const bots = [scout, docs]

const held: Record<string, string[]> = { 'bot-1': [], 'bot-2': [] }
const delivered: Record<string, string[]> = { 'bot-1': [], 'bot-2': [] }
const writes: { botId?: string; updates?: { paused?: boolean } }[] = []

/** The host's side of the state machine: a paused bot's chats keep their mail, a resume releases it. */
const fakeHost = vi.fn(
  async (method: string, params?: { botId?: string; updates?: { paused?: boolean } }) => {
    if (method === 'bots.list') {
      // Copies, as the RPC's JSON is: a handler formats after its write lands.
      return {
        id: 'r',
        ok: true as const,
        result: { bots: bots.map((bot) => ({ ...bot })), threadReplies: true }
      }
    }
    if (method === 'bots.update') {
      // Keyed by id, so a write aimed at another bot updates that one, as the host's does.
      const bot = bots.find((entry) => entry.id === params?.botId)
      if (!bot) {
        throw new Error(`no bot ${params?.botId}`)
      }
      writes.push({ botId: params?.botId, updates: params?.updates })
      if (params?.updates?.paused === true) {
        bot.paused = true
      } else if (params?.updates?.paused === false) {
        bot.paused = false
        delivered[bot.id]!.push(...held[bot.id]!.splice(0))
      }
      return { id: 'r', ok: true as const, result: { bot: { ...bot } } }
    }
    throw new Error(`unexpected ${method}`)
  }
)

function mail(botId: string, body: string): void {
  const bot = bots.find((entry) => entry.id === botId)
  if (bot?.paused) {
    held[botId]!.push(body)
  } else {
    delivered[botId]!.push(body)
  }
}

async function run(command: 'bot pause' | 'bot resume', name = 'Scout'): Promise<string> {
  const printed: string[] = []
  vi.spyOn(console, 'log').mockImplementation((line: string) => void printed.push(line))
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the handlers read only client.call.
  const client = { call: fakeHost } as unknown as RuntimeClient
  await BOT_LIFECYCLE_HANDLERS[command]!({
    flags: new Map<string, string | boolean>([['bot', name]]),
    client,
    cwd: '/',
    json: false
  })
  return printed.join('\n')
}

describe('bot pause and resume', () => {
  it('holds the mail a paused bot is sent, and hands it over when the owner resumes it', async () => {
    const paused = await run('bot pause')
    expect(scout.paused).toBe(true)
    expect(docs.paused).toBe(false)
    expect(paused).toContain('Paused Scout.')
    expect(paused).toContain('hold the mail they get')
    expect(paused).toContain('its runs are skipped')
    // The pause's one irreversible effect, and what it does not stop.
    expect(paused).toContain('asks it never read are dropped')
    expect(paused).toContain('already started finishes')

    // A paused bot's chats keep their mail; a running bot's take theirs at once.
    mail(scout.id, 'is the release ready?')
    mail(docs.id, 'is the review done?')
    expect(held[scout.id]).toEqual(['is the release ready?'])
    expect(delivered[scout.id]).toEqual([])
    expect(delivered[docs.id]).toEqual(['is the review done?'])

    const resumed = await run('bot resume')
    expect(scout.paused).toBe(false)
    expect(resumed).toContain('Resumed Scout.')
    expect(resumed).toContain('took the mail they held')
    expect(held[scout.id]).toEqual([])
    expect(delivered[scout.id]).toEqual(['is the release ready?'])

    // Every resume is written, even on a bot that reads as running: a pause still being saved does.
    await run('bot resume', 'Docs')
    expect(writes).toEqual([
      { botId: 'bot-1', updates: { paused: true } },
      { botId: 'bot-1', updates: { paused: false } },
      { botId: 'bot-2', updates: { paused: false } }
    ])
  })
})

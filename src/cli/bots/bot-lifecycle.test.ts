// A paused bot's mail waits and is handed over on resume: the pair of writes the CLI must get right,
// since a resume that never reaches the host leaves the bot's mail unread forever.
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RuntimeClient } from '../runtime/client'
import { BOT_LIFECYCLE_HANDLERS } from './bot-lifecycle'

afterEach(() => {
  vi.restoreAllMocks()
  held.length = 0
  delivered.length = 0
  updates.length = 0
  scout.paused = false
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
const held: string[] = []
const delivered: string[] = []
const updates: unknown[] = []

/** The host's side of the state machine: a paused bot's chats keep their mail, a resume releases it. */
const fakeHost = vi.fn(async (method: string, params?: { updates?: { paused?: boolean } }) => {
  if (method === 'bots.list') {
    return { id: 'r', ok: true as const, result: { bots: [scout], threadReplies: true } }
  }
  if (method === 'bots.update') {
    updates.push(params?.updates)
    if (params?.updates?.paused === true) {
      scout.paused = true
    } else if (params?.updates?.paused === false) {
      scout.paused = false
      delivered.push(...held.splice(0))
    }
    return { id: 'r', ok: true as const, result: { bot: scout } }
  }
  throw new Error(`unexpected ${method}`)
})

function mail(body: string): void {
  if (scout.paused) {
    held.push(body)
  } else {
    delivered.push(body)
  }
}

async function run(command: 'bot pause' | 'bot resume'): Promise<string> {
  const printed: string[] = []
  vi.spyOn(console, 'log').mockImplementation((line: string) => void printed.push(line))
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the handlers read only client.call.
  const client = { call: fakeHost } as unknown as RuntimeClient
  await BOT_LIFECYCLE_HANDLERS[command]!({
    flags: new Map<string, string | boolean>([['bot', 'Scout']]),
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
    expect(paused).toContain('Paused Scout.')
    expect(paused).toContain('hold the mail they get')
    expect(paused).toContain('its runs are skipped')

    mail('is the release ready?')
    expect(delivered).toEqual([])
    expect(held).toEqual(['is the release ready?'])

    const resumed = await run('bot resume')
    expect(scout.paused).toBe(false)
    expect(resumed).toContain('Resumed Scout.')
    expect(resumed).toContain('took the mail they held')
    expect(held).toEqual([])
    expect(delivered).toEqual(['is the release ready?'])

    expect(updates).toEqual([{ paused: true }, { paused: false }])
  })
})

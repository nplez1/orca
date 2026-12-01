import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Automation } from '../../../shared/automations/automation-definition'
import { webhookRuleId } from '../../../shared/connector-webhook-contract'
import { LocalWebhookForwarding, type LocalWebhookForwardingDeps } from './local-webhook-forwarding'
import { LOCAL_WEBHOOK_EPOCH, LocalWebhookStore, type LocalHook } from './local-webhook-store'

const BOT_A = 'bot-a'
const BOT_B = 'bot-b'
const TOKEN = 't'.repeat(40)

function hook(hookId: string, botId: string): LocalHook {
  return {
    hookId,
    token: TOKEN,
    automationId: `auto-${botId}`,
    botId,
    epoch: LOCAL_WEBHOOK_EPOCH,
    created: 1
  }
}

function automationOf(botId: string, hookId: string): Automation {
  const rule = {
    id: webhookRuleId(hookId),
    source: 'webhook' as const,
    event: 'call' as const,
    rev: 1
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: matching reads id, bot and on.
  return { id: `auto-${botId}`, enabled: true, bot: { botId }, on: [rule] } as unknown as Automation
}

let userDataPath: string
let store: LocalWebhookStore
let automations: Automation[]
let spawned: { repo: string; url: string; killed: number }[]
let bots: string[]

function forwarding(overrides: Partial<LocalWebhookForwardingDeps> = {}): LocalWebhookForwarding {
  return new LocalWebhookForwarding({
    store,
    automations: () => automations,
    // The listener the ingress URL is read from: nameable and bound, as published at start.
    listener: () => ({ url: (hookId: string) => `http://127.0.0.1:43000/hook/${hookId}` }),
    deliver: async () => 'kept',
    botRepos: () => ['nplez1/orca'],
    botExists: (botId) => bots.includes(botId),
    ghSignIn: async () => 'signed-in',
    ensureExtension: async () => true,
    spawnForwarder: (repo, url) => {
      const child = {
        repo,
        url,
        killed: 0,
        onExit: () => {},
        onReady: () => {},
        kill: () => {
          child.killed += 1
        }
      }
      spawned.push(child)
      return child
    },
    now: () => 1_000,
    ...overrides
  })
}

beforeEach(async () => {
  userDataPath = mkdtempSync(join(tmpdir(), 'orca-gh-forwarding-'))
  store = new LocalWebhookStore(userDataPath)
  await store.load()
  await store.putHook(hook('wh_aaaaaaaaaaaaaaaa', BOT_A))
  await store.putHook(hook('wh_bbbbbbbbbbbbbbbb', BOT_B))
  automations = [
    automationOf(BOT_A, 'wh_aaaaaaaaaaaaaaaa'),
    automationOf(BOT_B, 'wh_bbbbbbbbbbbbbbbb')
  ]
  spawned = []
  bots = [BOT_A, BOT_B]
})

afterEach(() => {
  rmSync(userDataPath, { recursive: true, force: true })
})

describe('two bots wanting the same repository', () => {
  it('shares one forwarder, even when they spell the owner differently', async () => {
    const subject = forwarding()
    // `StablyAI/orca` and `stablyai/orca` are one repository: two children would duplicate every event.
    const first = await subject.set(BOT_A, true, ['StablyAI/orca'])
    expect(spawned).toHaveLength(1)
    const second = await subject.set(BOT_B, true, ['stablyai/orca'])
    expect(spawned).toHaveLength(1)
    expect(spawned[0]!.killed).toBe(0)
    expect(second.repos).toMatchObject([
      { repo: 'StablyAI/orca', subscribers: 2, bots: [BOT_A, BOT_B] }
    ])

    // The first one leaves: still the second bot's stream.
    await subject.set(BOT_A, false)
    expect(spawned[0]!.killed).toBe(0)
    expect((await subject.state()).repos).toMatchObject([{ subscribers: 1, bots: [BOT_B] }])

    // The last one leaves: it stops.
    const last = await subject.set(BOT_B, false)
    expect(spawned[0]!.killed).toBe(1)
    expect(last.repos).toEqual([])
    expect(first.listening).toBe(true)
  })
})

describe('a switch that cannot work', () => {
  it('is refused, rather than left on with nothing behind it', async () => {
    const noExtension = forwarding({ ensureExtension: async () => false })
    await expect(noExtension.set(BOT_A, true)).rejects.toThrow('gh_webhook_missing')
    expect(store.subscriptions()).toEqual([])
    expect(spawned).toEqual([])

    const signedOut = forwarding({ ghSignIn: async () => 'signed-out' })
    await expect(signedOut.set(BOT_A, true)).rejects.toThrow('gh_signed_out')
    expect(store.subscriptions()).toEqual([])

    // No repos yet: the switch keeps the intent, and the bot's first repo fills it in later.
    let worksIn: string[] = []
    const noRepos = forwarding({ botRepos: () => worksIn })
    const kept = await noRepos.set(BOT_A, true)
    expect(kept.subscriptions).toEqual([{ botId: BOT_A, repos: [], source: 'workspaces' }])
    expect(kept.repos).toEqual([])
    // A caller that named no repo at all asked for forwarding with nothing behind it, and an
    // explicit list is never re-read, so that one is refused instead of stored forever.
    await expect(noRepos.set(BOT_A, true, [])).rejects.toThrow('no_repos')
    worksIn = ['nplez1/orca']
    await noRepos.refreshSubscriptions()
    // And the forwarder for it starts on that same change, with no second toggle: the whole point of
    // keeping the intent while the bot had nothing.
    noRepos.reconcile()
    expect(spawned.map((child) => child.repo)).toEqual(['nplez1/orca'])
    expect((await noRepos.state()).subscriptions).toEqual([
      { botId: BOT_A, repos: ['nplez1/orca'], source: 'workspaces' }
    ])
  })

  it('refuses a repo list that is not owner/name, before it can fail the store schema', async () => {
    const subject = forwarding()
    // A list the caller named is refused outright: silently widening it to the bot's workspaces, or
    // dropping the bad entry, would forward repositories nobody asked for.
    await expect(
      subject.set(BOT_A, true, ['  nplez1/orca  ', 'github.invalid/x/y', 'nplez1/orca'])
    ).rejects.toThrow('invalid_repos')
    expect(store.subscriptions()).toEqual([])

    // Surrounding space is not an invalid repo: it is trimmed, then stored once.
    await subject.set(BOT_A, true, ['  nplez1/orca  ', 'nplez1/orca'])
    expect(store.subscriptions()).toMatchObject([{ botId: BOT_A, repos: ['nplez1/orca'] }])
  })
})

describe('a bot that is deleted', () => {
  it('takes its switch with it on the next change', async () => {
    const subject = forwarding()
    await subject.set(BOT_A, true)
    await subject.set(BOT_B, true)
    bots = [BOT_B]
    await subject.refreshSubscriptions()
    expect(store.subscriptions().map((entry) => entry.botId)).toEqual([BOT_B])
    // Its forwarder is not restarted: the shared repo still has one subscriber.
    subject.reconcile()
    expect(spawned[0]!.killed).toBe(0)
  })

  it('follows the workspaces it works in, and does not undo a switch-off', async () => {
    const subject = forwarding({ botRepos: () => ['nplez1/orca', 'nplez1/other'] })
    await subject.set(BOT_A, true, ['nplez1/orca'])
    // An explicit list is the bot's own: refresh leaves it alone.
    await subject.refreshSubscriptions()
    expect(store.subscriptions()[0]?.repos).toEqual(['nplez1/orca'])

    await store.dropSubscription(BOT_A)
    await subject.set(BOT_A, true)
    expect(store.subscriptions()[0]).toMatchObject({ source: 'workspaces' })
    await subject.refreshSubscriptions()
    expect(store.subscriptions()[0]?.repos).toEqual(['nplez1/orca', 'nplez1/other'])

    // Switched off while a refresh would have written it back: the deletion wins.
    await store.dropSubscription(BOT_A)
    await subject.refreshSubscriptions()
    expect(store.subscriptions()).toEqual([])
  })
})

describe('the ingress', () => {
  it('is minted once, under the bots’ switches, and survives them going off', async () => {
    const subject = forwarding()
    await subject.set(BOT_A, true)
    const ingress = store.ingress()
    expect(ingress?.hookId).toMatch(/^wh_[A-Za-z0-9]{16}$/)
    // Turning it off keeps the token: a forwarder restarted later uses the same URL.
    await subject.set(BOT_A, false)
    expect(store.ingress()).toEqual(ingress)
  })
})

import { describe, expect, it } from 'vitest'
import { webhookRuleId } from '../../../shared/connector-webhook-contract'
import type { Automation } from '../../../shared/automations/automation-definition'
import type { WebhookFilters } from '../../../../cloud/packages/connector-contract/src/webhook-matcher'
import { ghEventTargets, githubRepoOfDelivery } from './gh-forward-event-rules'
import { LOCAL_WEBHOOK_EPOCH, type LocalHook, type LocalSubscription } from './local-webhook-store'

const MERGED = {
  headers: { 'x-github-event': 'pull_request' },
  body: {
    action: 'closed',
    pull_request: { merged: true, number: 42, base: { repo: { full_name: 'nplez1/orca' } } },
    repository: { full_name: 'nplez1/orca' }
  }
}
const OPENED = {
  headers: { 'x-github-event': 'pull_request' },
  body: {
    action: 'opened',
    pull_request: { merged: false, number: 7 },
    repository: { full_name: 'nplez1/orca' }
  }
}

function hook(hookId: string, botId: string, automationId: string): LocalHook {
  return {
    hookId,
    token: 't'.repeat(40),
    automationId,
    botId,
    epoch: LOCAL_WEBHOOK_EPOCH,
    created: 1
  }
}

function automation(
  id: string,
  botId: string,
  hookId: string,
  filters: WebhookFilters
): Automation {
  const rule = {
    ...filters,
    id: webhookRuleId(hookId),
    source: 'webhook' as const,
    event: 'call' as const,
    rev: 1
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: matching reads id, bot and on.
  return { id, enabled: true, bot: { botId }, on: [rule] } as unknown as Automation
}

const subscription = (botId: string, repos: string[]): LocalSubscription => ({
  botId,
  repos,
  source: 'explicit',
  at: 1
})

describe('a forwarded GitHub delivery', () => {
  const mergeHook = hook('wh_aaaaaaaaaaaaaaaa', 'bot-a', 'a1')
  const openHook = hook('wh_bbbbbbbbbbbbbbbb', 'bot-b', 'b1')
  const quietHook = hook('wh_cccccccccccccccc', 'bot-c', 'c1')

  it('becomes one target per subscribed rule whose filters hold, and no target for the others', () => {
    const automations = [
      // Subscribed, and this delivery is a merge: matches.
      automation('a1', 'bot-a', 'wh_aaaaaaaaaaaaaaaa', {
        where: [{ path: 'body.action', op: '=', values: ['closed'] }]
      }),
      // Subscribed, but its rule wants an opened pull request: the same delivery is not its event.
      automation('b1', 'bot-b', 'wh_bbbbbbbbbbbbbbbb', {
        where: [{ path: 'body.action', op: '=', values: ['opened'] }]
      }),
      // Never subscribed to this repo: its filters would match, and it still gets nothing.
      automation('c1', 'bot-c', 'wh_cccccccccccccccc', {
        where: [{ path: 'body.action', op: '=', values: ['closed'] }]
      })
    ]
    const input = {
      repo: githubRepoOfDelivery(MERGED),
      call: MERGED,
      hooks: [mergeHook, openHook, quietHook],
      automations
    }
    expect(
      ghEventTargets({
        ...input,
        subscriptions: [
          subscription('bot-a', ['nplez1/orca']),
          subscription('bot-b', ['nplez1/orca'])
        ]
      })
    ).toEqual([{ hookId: 'wh_aaaaaaaaaaaaaaaa', automationId: 'a1', botId: 'bot-a' }])

    // The same two subscriptions, the other delivery: the second rule takes it instead.
    expect(
      ghEventTargets({
        ...input,
        repo: githubRepoOfDelivery(OPENED),
        call: OPENED,
        subscriptions: [
          subscription('bot-a', ['nplez1/orca']),
          subscription('bot-b', ['nplez1/orca'])
        ]
      })
    ).toEqual([{ hookId: 'wh_bbbbbbbbbbbbbbbb', automationId: 'b1', botId: 'bot-b' }])
  })

  it('is about the repository GitHub names, whatever a rule says, and compares it folded', () => {
    const automations = [automation('a1', 'bot-a', 'wh_aaaaaaaaaaaaaaaa', {})]
    expect(githubRepoOfDelivery(MERGED)).toBe('nplez1/orca')
    expect(
      ghEventTargets({
        repo: githubRepoOfDelivery(MERGED),
        call: MERGED,
        hooks: [mergeHook],
        automations,
        subscriptions: [subscription('bot-a', ['NPLEZ1/Orca'])]
      })
    ).toEqual([{ hookId: 'wh_aaaaaaaaaaaaaaaa', automationId: 'a1', botId: 'bot-a' }])

    // Another repo: counted as unmatched, never handed to a rule that would have matched it.
    const elsewhere = {
      body: { action: 'closed', repository: { full_name: 'nplez1/other' } },
      headers: {}
    }
    expect(
      ghEventTargets({
        repo: githubRepoOfDelivery(elsewhere),
        call: elsewhere,
        hooks: [mergeHook],
        automations,
        subscriptions: [subscription('bot-a', ['nplez1/orca'])]
      })
    ).toEqual([])
    // A body with no repository at all names nothing to subscribe to.
    expect(githubRepoOfDelivery({ headers: {}, body: { zen: 'hi' } })).toBeNull()
  })

  it('skips a hook whose automation stopped listening for it', () => {
    expect(
      ghEventTargets({
        repo: 'nplez1/orca',
        call: MERGED,
        hooks: [mergeHook],
        // Saved with a different rule id: the switch is on, but no automation takes this hook now.
        automations: [automation('a1', 'bot-a', 'wh_zzzzzzzzzzzzzzzz', {})],
        subscriptions: [subscription('bot-a', ['nplez1/orca'])]
      })
    ).toEqual([])
  })
})

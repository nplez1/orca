// One forwarded delivery, many automations: the ingress is a single host-level URL, so the filter
// check that a hook's own URL used to imply happens here, once per subscribed bot's `webhook.call` rule.
// Matching decides only who is offered the delivery; each match then takes its own call, file and caps.
import {
  matchesWebhookCall,
  type WebhookCallView
} from '../../../../cloud/packages/connector-contract/src/webhook-matcher'
import { automationWebhookTrigger } from '../../../shared/automation-event-triggers'
import type { Automation } from '../../../shared/automations/automation-definition'
import { localHookListed } from './local-webhook-routes'
import type { LocalHook, LocalSubscription } from './local-webhook-store'

/**
 * What one forwarder streams: a curated set, not `*` — one process sends everything it forwards, and
 * the fan-out has to chew it on every delivery.
 */
export const GH_FORWARD_EVENTS = [
  'pull_request',
  'issues',
  'issue_comment',
  'check_run',
  'check_suite',
  'workflow_run',
  'push',
  'release'
] as const

/** A rule that took a delivery: its hook, and the automation and bot the call runs for. */
export type GhEventTarget = { hookId: string; automationId: string; botId: string }

function ownString(value: unknown, key: string): string | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null
  }
  const held = Object.getOwnPropertyDescriptor(value, key)?.value
  return typeof held === 'string' && held.length > 0 ? held : null
}

/**
 * The `owner/name` a delivery is about: GitHub's own `repository.full_name`, read from the body so no
 * rule's filters can change what a subscription means.
 */
export function githubRepoOfDelivery(call: WebhookCallView): string | null {
  const repository = Object.getOwnPropertyDescriptor(Object(call.body), 'repository')?.value
  const fullName = ownString(repository, 'full_name')?.trim() ?? ''
  return /^[^/\s]+\/[^/\s]+$/.test(fullName) ? fullName : null
}

/** Whether a subscription receives `repo`; repo names compare folded, as GitHub's do. */
function receives(subscription: LocalSubscription, repo: string): boolean {
  return subscription.repos.some((entry) => entry.toLowerCase() === repo)
}

/**
 * Every subscribed rule this delivery matches. Nothing matched is not an error: the ingress answers
 * 200 either way and the host counts it, so a pipe wired to the wrong repo is visible in the panel.
 */
export function ghEventTargets(input: {
  repo: string | null
  call: WebhookCallView
  hooks: readonly LocalHook[]
  automations: readonly Automation[]
  subscriptions: readonly LocalSubscription[]
}): GhEventTarget[] {
  const repo = input.repo?.toLowerCase()
  if (!repo || input.subscriptions.length === 0) {
    return []
  }
  const subscribed = new Map(
    input.subscriptions
      .filter((subscription) => receives(subscription, repo))
      .map((subscription) => [subscription.botId, subscription])
  )
  if (subscribed.size === 0) {
    return []
  }
  const targets: GhEventTarget[] = []
  for (const hook of input.hooks) {
    // A hook whose automation or bot left is not a subscriber, whatever the store still says.
    if (!subscribed.has(hook.botId) || !localHookListed(() => input.automations, hook)) {
      continue
    }
    const automation = input.automations.find((entry) => entry.id === hook.automationId)
    const rule = automation && automationWebhookTrigger(automation)
    if (rule && matchesWebhookCall(rule, input.call)) {
      targets.push({ hookId: hook.hookId, automationId: hook.automationId, botId: hook.botId })
    }
  }
  return targets
}

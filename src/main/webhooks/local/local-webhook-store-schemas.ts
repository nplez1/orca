// The shapes this computer's webhook file holds, beside the store that writes them: the cloud's ledger
// schemas are the cloud's, and these are the fork's — a hook bound to an automation, the host's own
// ingress hook, the bots' forwarding subscriptions, and one row per call whose body is its own file.
import { z } from 'zod'
import {
  WEBHOOK_CALL_ID_PATTERN,
  WEBHOOK_HOOK_ID_PATTERN
} from '../../../shared/connector-webhook-contract'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'

/** Repos one switch may subscribe to: a list this long is already the whole account. */
export const LOCAL_FORWARD_REPOS_MAX = 50
/** Local hooks have no revocation generation: one token, until the rule goes. */
export const LOCAL_WEBHOOK_EPOCH = 1

const HookId = lazyZodSchema(() => z.string().regex(WEBHOOK_HOOK_ID_PATTERN))
const CallId = lazyZodSchema(() => z.string().regex(WEBHOOK_CALL_ID_PATTERN))

export const LocalHook = lazyZodSchema(() =>
  z.object({
    hookId: HookId,
    token: z.string().min(16),
    automationId: z.string().min(1),
    botId: z.string().min(1),
    epoch: z.literal(LOCAL_WEBHOOK_EPOCH),
    created: z.number()
  })
)
export type LocalHook = z.infer<typeof LocalHook>

/** Where a call's body went; the body itself is beside it, in its own file. */
export const LocalCall = lazyZodSchema(() =>
  z.object({
    callId: CallId,
    hookId: HookId,
    createdAt: z.number()
  })
)
export type LocalCall = z.infer<typeof LocalCall>

/**
 * The host's own ingress hook: the URL `gh webhook forward` streams into. It belongs to no automation,
 * so it is kept apart from `hooks` — every automation-less change event would otherwise drop it.
 */
export const LocalIngress = lazyZodSchema(() =>
  z.object({
    hookId: HookId,
    token: z.string().min(16),
    created: z.number()
  })
)
export type LocalIngress = z.infer<typeof LocalIngress>

/** `workspaces`: the list was the bot's repos when it was switched on; `explicit` names its own. */
export const LocalSubscription = lazyZodSchema(() =>
  z.object({
    botId: z.string().min(1),
    repos: z.array(z.string().min(3)).max(LOCAL_FORWARD_REPOS_MAX),
    source: z.enum(['workspaces', 'explicit']),
    at: z.number()
  })
)
export type LocalSubscription = z.infer<typeof LocalSubscription>

/** What the ingress has seen: a pipe that matches nothing is visible here instead of silent. */
export const LocalForwarding = lazyZodSchema(() =>
  z.object({
    /** Deliveries at least one subscribed bot's rule matched. */
    matched: z.number().int().nonnegative(),
    /** Deliveries no subscribed bot's rule matched: kept, and counted. */
    unmatched: z.number().int().nonnegative(),
    /** When the count last moved, or 0 before the first delivery. */
    at: z.number()
  })
)
export type LocalForwarding = z.infer<typeof LocalForwarding>

/** A hook minted for an automation that has not been saved yet, so a change in between cannot drop it. */
export const LocalIntent = lazyZodSchema(() =>
  z.object({
    automationId: z.string().min(1),
    hookId: HookId,
    createdAt: z.number()
  })
)
export type LocalIntent = z.infer<typeof LocalIntent>

/**
 * One bot's switch, kept only if it reads: a row a newer build wrote costs that row, never every
 * other bot's switch, and never the hooks and calls beside it.
 */
const Subscriptions = lazyZodSchema(() =>
  z.array(z.unknown()).transform((rows) =>
    rows.flatMap((row) => {
      const parsed = LocalSubscription.safeParse(row)
      if (!parsed.success) {
        console.warn('[webhooks] dropping an unreadable forwarding subscription')
        return []
      }
      return [parsed.data]
    })
  )
)

export const StoredStore = lazyZodSchema(() =>
  z.object({
    hooks: z.array(LocalHook),
    calls: z.array(LocalCall),
    intents: z.array(LocalIntent).default([]),
    ingress: LocalIngress.nullable().default(null).catch(null),
    subscriptions: Subscriptions.default([]),
    forwarding: LocalForwarding.default({ matched: 0, unmatched: 0, at: 0 }).catch({
      matched: 0,
      unmatched: 0,
      at: 0
    })
  })
)
export type StoredStore = z.infer<typeof StoredStore>

export const emptyStore = (): StoredStore => ({
  hooks: [],
  calls: [],
  intents: [],
  ingress: null,
  subscriptions: [],
  forwarding: { matched: 0, unmatched: 0, at: 0 }
})

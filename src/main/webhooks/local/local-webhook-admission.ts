// What a local delivery is allowed to become: the hourly cap re-checked as the call is kept, the call
// row and its body written durably, then one run through the ordinary event path.
import { WEBHOOK_RUN_CAPS } from '../../../shared/connector-webhook-contract'
import type { WebhookCallRuns } from '../webhook-call-runs'
import type { WebhookHostLedger } from '../webhook-host-ledger'
import type { WebhookRecoverySweep } from '../webhook-recovery-sweep'
import { deliveryOf, eventOf } from './local-webhook-delivery'
import {
  LOCAL_WEBHOOK_HOUR_MS,
  type LocalWebhookCall,
  type LocalWebhookVerdict
} from './local-webhook-listener'
import type { LocalWebhookStore } from './local-webhook-store'

export type LocalWebhookAdmissionDeps = {
  store: LocalWebhookStore
  ledger: WebhookHostLedger
  runs: WebhookCallRuns
  sweep: WebhookRecoverySweep
  /** The ingress is not a rule: its deliveries are capped per matched rule, one cap each. */
  isIngress: (hookId: string) => boolean
  /** One ingress delivery, offered to every rule that takes it. */
  fanOut: (call: LocalWebhookCall) => Promise<LocalWebhookVerdict>
}

export class LocalWebhookAdmission {
  /** Calls past the cap check but not yet in the ledger, per hook; the check and this move together. */
  private readonly admitting = new Map<string, number>()

  constructor(private readonly deps: LocalWebhookAdmissionDeps) {}

  taken(hookId: string, since: number): number {
    if (this.deps.isIngress(hookId)) {
      return 0
    }
    const kept = this.deps.ledger
      .calls()
      .filter((call) => call.hookId === hookId && call.occurredAt >= since).length
    return kept + (this.admitting.get(hookId) ?? 0)
  }

  private admit(hookId: string, change: 1 | -1): void {
    const next = (this.admitting.get(hookId) ?? 0) + change
    if (next > 0) {
      this.admitting.set(hookId, next)
    } else {
      this.admitting.delete(hookId)
    }
  }

  async deliver(call: LocalWebhookCall): Promise<LocalWebhookVerdict> {
    const { store, runs, sweep } = this.deps
    const hook = store.hook(call.hookId)
    if (!hook) {
      // Not an automation's hook: the host's own ingress, which fans out to whichever rules take it.
      return this.deps.isIngress(call.hookId) ? this.deps.fanOut(call) : 'failed'
    }
    // Asked again here, and reserved in the same breath: reading the body was awaited, so senders that
    // arrived together all passed the listener's check, and only a synchronous check-then-count holds.
    const since = call.envelope.receivedAt - LOCAL_WEBHOOK_HOUR_MS
    if (this.taken(call.hookId, since) >= WEBHOOK_RUN_CAPS.hookDefault) {
      return 'over_cap'
    }
    this.admit(call.hookId, 1)
    try {
      const kept = await store.putCall(
        { callId: call.callId, hookId: call.hookId, createdAt: call.envelope.receivedAt },
        call.envelope
      )
      if (!kept) {
        // Its hook went while the body was being written: nothing is left to answer for this call.
        return 'failed'
      }
      if (!runs.receive(deliveryOf(hook, call), eventOf(hook, call))) {
        await store.dropCall(call.callId)
        return 'failed'
      }
      sweep.arm()
      return 'kept'
    } catch (error) {
      console.warn('[webhooks] could not keep a local call', error)
      return 'failed'
    } finally {
      this.admit(call.hookId, -1)
    }
  }
}

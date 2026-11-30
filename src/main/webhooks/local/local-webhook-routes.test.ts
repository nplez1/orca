// The list a signed-out host has to answer itself: the cloud is configured, so its read comes back
// 401 rather than missing, and that used to fail the whole local list with `webhooks_unavailable`.
import { describe, expect, it } from 'vitest'
import { localWebhookRoutes } from './local-webhook-routes'

const signedOut = { ok: false as const, status: 401, error: 'signed_out', retryAfterMs: null }

function routesWith(cloud: unknown) {
  return localWebhookRoutes({
    cloud,
    store: { hooks: () => [], hook: () => undefined, call: () => undefined },
    ledger: { hook: () => undefined },
    automations: () => [],
    listener: () => ({ listening: () => true })
  } as never)
}

describe('a signed-out cloud', () => {
  it('does not fail the list, because this host answers its own hooks', async () => {
    const routes = routesWith({ list: async () => signedOut })
    await expect(routes.list('bot-1')).resolves.toEqual({ ok: true, value: { hooks: [] } })
  })

  it('still reports an unrelated cloud failure', async () => {
    const routes = routesWith({
      list: async () => ({ ok: false, status: 500, error: null, retryAfterMs: null })
    })
    await expect(routes.list('bot-1')).resolves.toMatchObject({ ok: false, status: 500 })
  })
})

// The list a signed-out host has to answer itself: the cloud is configured, so its read comes back
// 401 rather than missing, and that used to fail the whole local list with `webhooks_unavailable`.
import { describe, expect, it } from 'vitest'
import { localWebhookRoutes, type LocalWebhookRoutesDeps } from './local-webhook-routes'

const signedOut = { ok: false as const, status: 401, error: 'signed_out', retryAfterMs: null }

function asDeps(fields: Record<string, unknown>): LocalWebhookRoutesDeps {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: each case supplies only the members the route it calls reads.
  return fields as unknown as LocalWebhookRoutesDeps
}

function routesWith(list: (botId: string) => Promise<unknown>) {
  return localWebhookRoutes(
    asDeps({
      cloud: { list },
      store: { hooks: () => [], hook: () => undefined, call: () => undefined },
      ledger: { hook: () => undefined },
      automations: () => [],
      listener: () => ({ listening: () => true })
    })
  )
}

describe('a signed-out cloud', () => {
  it('does not fail the list, because this host answers its own hooks', async () => {
    const routes = routesWith(async () => signedOut)
    await expect(routes.list('bot-1')).resolves.toEqual({ ok: true, value: { hooks: [] } })
  })

  it('reports a 401 that is not the cloud signing out, because that is a rejected token', async () => {
    const routes = routesWith(async () => ({
      ok: false,
      status: 401,
      error: 'token_rejected',
      retryAfterMs: null
    }))
    await expect(routes.list('bot-1')).resolves.toMatchObject({ ok: false, status: 401 })
  })

  it('still reports an unrelated cloud failure', async () => {
    const routes = routesWith(async () => ({
      ok: false,
      status: 500,
      error: null,
      retryAfterMs: null
    }))
    await expect(routes.list('bot-1')).resolves.toMatchObject({ ok: false, status: 500 })
  })
})

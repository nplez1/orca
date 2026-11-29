// The record side of a release: what the store says while a channel is being torn down.
import type { PhotonCredential } from './photon-api'
import { requirePhotonAccount } from './photon-credentials'
import type { PhotonStore } from './photon-store'

/** Released before the teardown can fail, so the health tick retries a half-finished one. */
export function markPhotonReleased(store: PhotonStore, botId: string): Promise<unknown> {
  return store.updateBot(botId, (current) =>
    current.released ? null : { ...current, released: true, releasedAt: Date.now() }
  )
}

/**
 * Why the record is written even when the key is gone: a bot that is going must not keep reading, and an
 * unreleased record is what startAll reopens. The error still reaches the caller, so nothing claims the
 * number and key were revoked.
 */
export async function credentialOrReleased(
  store: PhotonStore,
  botId: string
): Promise<PhotonCredential> {
  try {
    return (await requirePhotonAccount(store)).credential
  } catch (error) {
    await markPhotonReleased(store, botId)
    throw error
  }
}

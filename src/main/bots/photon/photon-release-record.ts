// The record side of a release: what the store says while a channel is being torn down.
import type { PhotonCredential } from './photon-api'
import { requirePhotonAccount } from './photon-credentials'
import type { PhotonStore } from './photon-store'

/** Written in the store's queue, so a `member.add` in flight cannot put `released: false` back over it. */
export function markPhotonReleased(store: PhotonStore, botId: string): Promise<unknown> {
  return store.updateBot(botId, (current) =>
    current.released ? null : { ...current, released: true, releasedAt: Date.now() }
  )
}

/**
 * The delete path's credential read. A bot that is going gets its tombstone even when the key is gone,
 * because an unreleased record is what startAll reopens; the error still reaches the caller, so nothing
 * claims the number and key were revoked. An explicit release never comes through here: it authenticates
 * first, because a tombstone written by a release that released nothing hides the only retry the owner has.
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

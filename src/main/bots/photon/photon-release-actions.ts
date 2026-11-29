// The two ways a channel is let go, which differ in exactly one thing: what may happen when the account
// key is gone. Both go through `photon-release-record.ts` for the tombstone, so the record a release
// leaves behind is one place's business and the order of the stop around it is this file's.
import type { PhotonCredential } from './photon-api'
import { requirePhotonAccount } from './photon-credentials'
import { releasePhotonSpectrumChannel } from './photon-credential-modes'
import { credentialOrReleased, markPhotonReleased } from './photon-release-record'
import type { PhotonSpectrumReleaseDeps } from './photon-credential-modes'
import type { PhotonStreams } from './photon-streams'
import type { PhotonTeardown, PhotonReleaseOutcome } from './photon-teardown'

export type PhotonReleaseDeps = PhotonSpectrumReleaseDeps & {
  streams: PhotonStreams
  teardown: PhotonTeardown
}

/** The owner's explicit release, which authenticates first: a release that could not reach the account
 *  released nothing, so it writes no tombstone and the card keeps offering the retry it still needs. */
export async function releasePhotonBot(
  deps: PhotonReleaseDeps,
  botId: string
): Promise<PhotonReleaseOutcome> {
  const spectrumRelease = await releasePhotonSpectrumChannel(deps, botId)
  if (spectrumRelease) {
    return spectrumRelease
  }
  const account = (await requirePhotonAccount(deps.store)).credential
  return tearDownReleased(deps, botId, account)
}

/** A bot being deleted, which must never survive as a live stream: the tombstone is written even when the
 *  key is gone, because an unreleased record is what startAll reopens. */
export async function deletePhotonBot(
  deps: PhotonReleaseDeps,
  botId: string
): Promise<PhotonReleaseOutcome> {
  const spectrumRelease = await releasePhotonSpectrumChannel(deps, botId)
  if (spectrumRelease) {
    return spectrumRelease
  }
  deps.streams.stop(botId)
  const account = await credentialOrReleased(deps.store, botId)
  return tearDownReleased(deps, botId, account)
}

/** Stopped on both sides of the tombstone: a start that read the record before it was written is what the
 *  second stop catches, since startAll and the tick both reopen a bot whose record is not released. */
async function tearDownReleased(
  deps: PhotonReleaseDeps,
  botId: string,
  account: PhotonCredential
): Promise<PhotonReleaseOutcome> {
  deps.streams.stop(botId)
  await markPhotonReleased(deps.store, botId)
  deps.streams.stop(botId)
  return deps.teardown.releaseBot({ botId, account })
}

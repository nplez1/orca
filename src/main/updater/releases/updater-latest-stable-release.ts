import { PROTOCOL_VERSION } from '../../daemon/protocol/daemon-protocol-version'
import { normalizeTagToVersion } from '../../../shared/updater/release-channel'
import { isForkReleaseVersion, isPrereleaseVersion, isValidVersion } from './updater-fallback'
import { getPlatformManifestStatus, requestReleaseHead } from './updater-release-readiness'
import { isHeldForDaemonProtocol } from './updater-daemon-protocol-hold'

export type LatestStableReleaseTagResult = {
  tag: string | null
  /** The latest stable tag, held because it would downgrade the daemon protocol. */
  daemonProtocolHeldTag?: string
}

export async function fetchLatestStableReleaseTag(
  currentVersion: string,
  runningDaemonProtocolVersion: number = PROTOCOL_VERSION
): Promise<LatestStableReleaseTagResult> {
  try {
    // Resolve only the release-page redirect; installer redirects continue on to signed storage URLs.
    const latestUrl = 'https://github.com/nplez1/orca/releases/latest'
    const response = await requestReleaseHead(latestUrl)
    if (!response?.redirectUrl || response.statusCode < 300 || response.statusCode >= 400) {
      return { tag: null }
    }
    const target = new URL(response.redirectUrl, latestUrl)
    const match = target.pathname.match(/^\/nplez1\/orca\/releases\/tag\/([^/]+)$/)
    if (target.origin !== 'https://github.com' || !match) {
      return { tag: null }
    }
    const tag = decodeURIComponent(match[1])
    const version = normalizeTagToVersion(tag)
    // Why the fork's own line is allowed here: every release this fork publishes carries the
    // `-np.<n>` prerelease suffix, so rejecting prereleases rejected the only thing `releases/latest`
    // can resolve to here — the fallback could never pin a feed.
    if (
      !isValidVersion(version) ||
      (isPrereleaseVersion(version) && !isForkReleaseVersion(version))
    ) {
      return { tag: null }
    }
    const manifest = await getPlatformManifestStatus(tag)
    if (manifest.readiness !== 'ready') {
      return { tag: null }
    }
    return isHeldForDaemonProtocol(currentVersion, runningDaemonProtocolVersion, version, manifest)
      ? { tag: null, daemonProtocolHeldTag: tag }
      : { tag }
  } catch {
    return { tag: null }
  }
}

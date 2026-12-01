import { describe, expect, it } from 'vitest'
import {
  MAIN_RELEASE_REPO,
  OFFERED_RELEASE_CHANNELS,
  getReleaseRepoForChannel,
  getVersionChannel,
  hasDedicatedReleaseRepo,
  isReleaseChannel,
  parseDevBuildStamp
} from './release-channel'

// Upstream retired the daily channel (#52449); installs and settings from that era must degrade to the
// main release feed.
describe('retired daily release channel', () => {
  const legacyDailyVersion = '1.4.178-daily.202611281200'

  // LOCAL(nplez1): upstream dropped 'daily' from the channel list outright; this fork keeps it accepted
  // (local(update) in LOCAL-PATCHES.md) so a setting persisted by an older build still resolves through
  // the fork's own repo map instead of an upstream one — hidden from the picker, never deleted.
  it('still accepts a persisted daily override, and offers it nowhere', () => {
    expect(isReleaseChannel('daily')).toBe(true)
    expect(OFFERED_RELEASE_CHANNELS).not.toContain('daily')
    expect(getReleaseRepoForChannel('daily')).toBe(MAIN_RELEASE_REPO)
    expect(isReleaseChannel('rc')).toBe(true)
  })

  it('routes an installed daily build to the main repo as a prerelease', () => {
    const channel = getVersionChannel(legacyDailyVersion)
    expect(channel).toBe('rc')
    expect(channel && hasDedicatedReleaseRepo(channel)).toBe(false)
    expect(parseDevBuildStamp(legacyDailyVersion)).toBeNull()
    expect(getReleaseRepoForChannel(channel ?? 'stable')).toBe(MAIN_RELEASE_REPO)
  })

  it('still classifies the remaining dev channels', () => {
    expect(getVersionChannel('1.4.178-hourly.202611281200')).toBe('hourly')
    expect(getVersionChannel('v1.4.178-adhoc.20261128120000')).toBe('adhoc')
  })
})

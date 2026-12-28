import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installNetRequestFetchAdapter } from '../testing/updater-net-request.fixture'

const ORIGINAL_PLATFORM = process.platform
const ORIGINAL_ARCH = process.arch

const { netFetchMock, netRequestMock } = vi.hoisted(() => ({
  netFetchMock: vi.fn(),
  netRequestMock: vi.fn()
}))

vi.mock('electron', () => ({
  net: { fetch: netFetchMock, request: netRequestMock }
}))
vi.mock('../../network/http-client', () => ({
  getMainHttpClient: () => ({
    fetch: (url: string, init?: RequestInit) => netFetchMock(url, init),
    proxySession: () => null
  })
}))

// LOCAL(nplez1): the feed is this fork's repo, pinned in the one reader the merge left behind —
// `updater-release-feed-fetch.ts`, upstream's atom reader re-pointed at `nplez1/orca`. The fork's
// release-list reader was superseded by it and was deliberately not restored; see LOCAL-PATCHES.md
// § `local(updater)` and local/sync/convergence-ledger.md § "upstream's new reader is re-pinned".
const ATOM_FEED_URL = 'https://github.com/nplez1/orca/releases.atom'

function buildAtomFeed(tags: string[], updatedAt: Record<string, string> = {}): string {
  const entries = tags
    .map(
      (tag) =>
        `<entry>${updatedAt[tag] ? `<updated>${updatedAt[tag]}</updated>` : ''}<link rel="alternate" type="text/html" href="https://github.com/nplez1/orca/releases/tag/${tag}"/><title>${tag}</title></entry>`
    )
    .join('')
  return `<?xml version="1.0" encoding="UTF-8"?><feed>${entries}</feed>`
}

function buildManifest(tag: string): string {
  const version = tag.replace(/^v/i, '')
  return [
    `version: ${version}`,
    'files:',
    `  - url: Orca-${version}-arm64-mac.zip`,
    '    sha512: test',
    `path: Orca-${version}-arm64-mac.zip`
  ].join('\n')
}

function atomResponse(tags: string[], updatedAt: Record<string, string> = {}): Response {
  return new Response(buildAtomFeed(tags, updatedAt))
}

const MANIFEST_URL_RE = /\/releases\/download\/([^/]+)\/latest(?:-[a-z0-9-]+)?\.yml$/
const ASSET_URL_RE = /\/releases\/download\/([^/]+)\/(.+)$/

/**
 * The atom feed the resolver reads, plus the manifests and installer assets behind it. A fork feed
 * carries the parent repo's entries too, and those tags have no manifest in this repo — which is what
 * the readiness states below have to survive.
 */
function respondWithAtom(
  tags: string[],
  missingManifestTags: string[] = [],
  missingAssetTags: string[] = [],
  unavailableManifestTags: string[] = [],
  updatedAt: Record<string, string> = {}
): void {
  const missingManifests = new Set(missingManifestTags)
  const missingAssets = new Set(missingAssetTags)
  const unavailableManifests = new Set(unavailableManifestTags)
  netFetchMock.mockImplementation((url: string, init?: { method?: string }) => {
    if (url === ATOM_FEED_URL) {
      return Promise.resolve(atomResponse(tags, updatedAt))
    }

    const manifestMatch = url.match(MANIFEST_URL_RE)
    if (manifestMatch) {
      const tag = decodeURIComponent(manifestMatch[1])
      if (unavailableManifests.has(tag)) {
        return Promise.resolve(new Response('', { status: 503 }))
      }
      return Promise.resolve(
        missingManifests.has(tag)
          ? new Response('', { status: 404 })
          : new Response(buildManifest(tag))
      )
    }

    const assetMatch = url.match(ASSET_URL_RE)
    if (assetMatch && init?.method === 'HEAD') {
      const tag = decodeURIComponent(assetMatch[1])
      return Promise.resolve(new Response('', { status: missingAssets.has(tag) ? 404 : 200 }))
    }

    return Promise.resolve(new Response('', { status: 404 }))
  })
}

/** A fork feed carries the parent repo's entries too; those tags have no manifest in this repo. */
function respondWithForkFeed(tags: string[], missingManifestTags: string[]): void {
  const missing = new Set(missingManifestTags)
  netFetchMock.mockImplementation((url: string) => {
    if (url === ATOM_FEED_URL) {
      return Promise.resolve(atomResponse(tags))
    }
    const manifestMatch = url.match(MANIFEST_URL_RE)
    if (manifestMatch) {
      const tag = decodeURIComponent(manifestMatch[1])
      return Promise.resolve(
        missing.has(tag) ? new Response('', { status: 404 }) : new Response(buildManifest(tag))
      )
    }
    if (url.includes('/releases/download/')) {
      return Promise.resolve(new Response('', { status: 200 }))
    }
    return Promise.resolve(new Response('', { status: 404 }))
  })
}

function setPlatformForTest(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value: platform })
}

function setArchForTest(arch: NodeJS.Architecture): void {
  Object.defineProperty(process, 'arch', { value: arch })
}

async function firstNewerTag(version: string): Promise<string | null> {
  const { fetchNewerReleaseTagsWithReadiness } = await import('./updater-prerelease-feed')
  return (await fetchNewerReleaseTagsWithReadiness(version, 1)).tags[0] ?? null
}

async function newerReleaseTags(version: string, count: number): Promise<string[]> {
  const { fetchNewerReleaseTagsWithReadiness } = await import('./updater-prerelease-feed')
  return (await fetchNewerReleaseTagsWithReadiness(version, count)).tags
}

describe('fetchNewerReleaseTag', () => {
  beforeEach(() => {
    vi.resetModules()
    netFetchMock.mockReset()
    netRequestMock.mockReset()
    installNetRequestFetchAdapter(netRequestMock, netFetchMock)
  })

  afterEach(() => {
    setPlatformForTest(ORIGINAL_PLATFORM)
    setArchForTest(ORIGINAL_ARCH)
  })

  it('reports not-ready with last-good when newer platform updater manifests are missing', async () => {
    respondWithAtom(
      ['v1.4.1-rc.4', 'v1.4.1-rc.3', 'v1.4.1-rc.2', 'v1.4.1-rc.1'],
      ['v1.4.1-rc.4', 'v1.4.1-rc.3']
    )

    const { fetchNewerReleaseTagsWithReadiness } = await import('./updater-prerelease-feed')

    expect(await firstNewerTag('1.4.1-rc.1')).toBeNull()
    expect(await fetchNewerReleaseTagsWithReadiness('1.4.1-rc.1', 2)).toEqual({
      tags: [],
      state: 'not-ready',
      lastGoodTag: 'v1.4.1-rc.2'
    })
  })

  it('reports manifest transport failures as unavailable', async () => {
    respondWithAtom(['v1.4.2'], [], [], ['v1.4.2'])

    const { fetchNewerReleaseTagsWithReadiness } = await import('./updater-prerelease-feed')

    await expect(fetchNewerReleaseTagsWithReadiness('1.4.0', 1)).resolves.toEqual({
      tags: [],
      state: 'unavailable',
      unavailableReason: 'manifest'
    })
  })

  it('reports not-ready with last-good when newer manifest assets are not reachable yet', async () => {
    respondWithAtom(['v1.4.3', 'v1.4.2', 'v1.4.1'], [], ['v1.4.3'])

    const { fetchNewerReleaseTagsWithReadiness } = await import('./updater-prerelease-feed')

    expect(await firstNewerTag('1.4.0')).toBeNull()
    expect(await fetchNewerReleaseTagsWithReadiness('1.4.0', 1)).toEqual({
      tags: [],
      state: 'not-ready',
      lastGoodTag: 'v1.4.2'
    })
  })

  it('does not return the current tag as the primary update when newer manifests are missing', async () => {
    respondWithAtom(['v1.4.1-rc.3', 'v1.4.1-rc.2', 'v1.4.1-rc.1'], ['v1.4.1-rc.3', 'v1.4.1-rc.2'])

    expect(await firstNewerTag('1.4.1-rc.1')).toBeNull()
    expect(await newerReleaseTags('1.4.1-rc.1', 2)).toEqual([])
  })

  // Every candidate in the probe window is in flight at once, so a slow manifest does not serialize
  // the check behind the ones above it.
  it('probes the newer candidates concurrently, reading the feed once', async () => {
    const newerTags = [
      'v1.4.8-rc.0',
      'v1.4.7-rc.0',
      'v1.4.6-rc.0',
      'v1.4.5-rc.0',
      'v1.4.4-rc.0',
      'v1.4.3-rc.0'
    ]
    const manifestUrls: string[] = []
    const manifestResolvers: (() => void)[] = []

    netFetchMock.mockImplementation((url: string) => {
      if (url === ATOM_FEED_URL) {
        return Promise.resolve(atomResponse([...newerTags, 'v1.4.2-rc.0']))
      }

      manifestUrls.push(url)
      return new Promise((resolve) => {
        manifestResolvers.push(() => {
          resolve(new Response('', { status: 404 }))
        })
      })
    })

    const result = newerReleaseTags('1.4.2-rc.0', 2)

    await vi.waitFor(() => {
      expect(manifestUrls).toHaveLength(newerTags.length)
    })
    expect(manifestResolvers).toHaveLength(newerTags.length)

    for (const resolveManifest of manifestResolvers) {
      resolveManifest()
    }

    await expect(result).resolves.toEqual([])
    // One atom feed, then one manifest probe per candidate.
    expect(netFetchMock).toHaveBeenCalledTimes(newerTags.length + 1)
  })

  // LOCAL(nplez1): the fork's repo is pinned in the reader's own URL, so the feed it reads and the
  // manifests it probes are this repo's — an upstream-repository literal here would offer the wrong build.
  it("reads this fork's atom feed, and only that feed", async () => {
    respondWithAtom(['v1.4.214-np.41'])
    const urls: string[] = []
    const respond = netFetchMock.getMockImplementation()
    netFetchMock.mockImplementation((url: string, init?: { method?: string }) => {
      urls.push(url)
      return respond?.(url, init)
    })

    expect(await firstNewerTag('1.4.214-np.40')).toBe('v1.4.214-np.41')
    expect(urls[0]).toBe(ATOM_FEED_URL)
    expect(
      urls.every(
        (url) => url === ATOM_FEED_URL || url.startsWith('https://github.com/nplez1/orca/')
      )
    ).toBe(true)
  })

  // A 4xx will not change on retry, so the check has to report it rather than wait out the deadline.
  it('reports an unreachable feed as unavailable', async () => {
    netFetchMock.mockImplementation(() => Promise.resolve(new Response('', { status: 404 })))

    const { fetchNewerReleaseTagsWithReadiness } = await import('./updater-prerelease-feed')

    await expect(fetchNewerReleaseTagsWithReadiness('1.4.0', 1)).resolves.toEqual({
      tags: [],
      state: 'unavailable',
      unavailableReason: 'feed'
    })
    expect(netFetchMock).toHaveBeenCalledTimes(1)
  })
})

describe('fork feed readiness', () => {
  beforeEach(() => {
    vi.resetModules()
    netFetchMock.mockReset()
    netRequestMock.mockReset()
    installNetRequestFetchAdapter(netRequestMock, netFetchMock)
  })

  afterEach(() => {
    setPlatformForTest(ORIGINAL_PLATFORM)
  })

  // A fork's releases.atom carries the parent's release entries too, and those tags have no
  // manifest in this repo. So last-good has to be found behind them, not just at the newest entry.
  // The reader probes a bounded window past the newest newer tag, so the mirrored entries here stay
  // inside it; a feed with more manifest-less tags than that is out of this reader's reach.
  it("finds this repo's own release behind the parent repo's entries in a fork feed", async () => {
    respondWithForkFeed(
      ['v1.4.202', 'v1.4.201', 'v1.4.200', 'v1.4.199', 'v1.4.198', 'v1.4.197-np.7'],
      ['v1.4.202', 'v1.4.201', 'v1.4.200', 'v1.4.199', 'v1.4.198']
    )

    const { fetchNewerReleaseTagsWithReadiness } = await import('./updater-prerelease-feed')

    await expect(fetchNewerReleaseTagsWithReadiness('1.4.197-np.6', 1)).resolves.toEqual({
      tags: [],
      state: 'not-ready',
      lastGoodTag: 'v1.4.197-np.7'
    })
  })
})

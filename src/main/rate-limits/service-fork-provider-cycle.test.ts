import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProviderRateLimits } from '../../shared/agent-usage/rate-limits/rate-limit-types'
import { RateLimitService } from './service/rate-limit-service'
import { fetchActiveClaudeRateLimits } from './providers/claude/claude-active-usage-fetch'
import { fetchCodexRateLimits } from './providers/codex/codex-fetcher'
import { fetchDeepSeekRateLimits } from './deepseek/deepseek-fetcher'
import { fetchFireworksRateLimits } from './fireworks/fireworks-fetcher'
import { fetchCopilotRateLimits } from './copilot/copilot-fetcher'
import { readCopilotGhCredentialsForCycle } from './copilot/copilot-gh-credentials'
import {
  asRateLimitWindow,
  creditsProvider,
  deferred,
  FakeRateLimitWindow,
  flushMicrotasks,
  mockFreshBackgroundProviderFetches,
  okProvider,
  resetRateLimitProviderMocks
} from './service/rate-limit-service-test-harness'

const realSetTimeout = globalThis.setTimeout

/** Let real fs credential-stat checks finish before invalidating mid-cycle. */
async function waitForCycleFetch(): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    if (vi.mocked(fetchActiveClaudeRateLimits).mock.calls.length >= 2) {
      return
    }
    await new Promise<void>((resolve) => realSetTimeout(resolve, 0))
  }
  throw new Error('cycle did not start its Claude fetch')
}

vi.mock('./providers/claude/claude-active-usage-fetch', () => ({
  fetchActiveClaudeRateLimits: vi.fn()
}))

vi.mock('./providers/claude/claude-managed-account-usage', () => ({
  fetchInactiveClaudeAccountUsage: vi.fn()
}))

vi.mock('./providers/codex/codex-fetcher', () => ({
  consumeCodexRateLimitResetCredit: vi.fn(),
  fetchCodexRateLimits: vi.fn()
}))

vi.mock('./providers/kimi/kimi-fetcher', () => ({
  fetchKimiRateLimits: vi.fn()
}))

vi.mock('./providers/opencode-go/opencode-go-usage-source-selection', () => ({
  fetchOpenCodeGoUsage: vi.fn()
}))

vi.mock('./providers/minimax/minimax-fetcher', () => ({
  fetchMiniMaxRateLimits: vi.fn()
}))
vi.mock('./providers/mistral-vibe/mistral-vibe-usage-fetcher', () => ({
  fetchMistralVibeRateLimits: vi.fn(async () => ({
    provider: 'mistral-vibe',
    session: null,
    weekly: null,
    monthly: null,
    updatedAt: 0,
    error: null,
    status: 'unavailable'
  }))
}))

vi.mock('./deepseek/deepseek-fetcher', () => ({
  fetchDeepSeekRateLimits: vi.fn()
}))

vi.mock('./fireworks/fireworks-fetcher', () => ({
  fetchFireworksRateLimits: vi.fn()
}))

vi.mock('./deepinfra/deepinfra-fetcher', () => ({
  fetchDeepInfraRateLimits: vi.fn()
}))

vi.mock('./copilot/copilot-fetcher', () => ({
  fetchCopilotRateLimits: vi.fn()
}))

vi.mock('./copilot/copilot-gh-credentials', () => ({
  resolveGhCopilotCredentials: vi.fn(async () => ({ status: 'gh-missing' })),
  refreshCopilotGhCredentials: vi.fn(async () => ({ status: 'gh-missing' })),
  readCopilotGhCredentialsForCycle: vi.fn(() => null),
  getCachedCopilotGhCredentials: vi.fn(() => null)
}))

vi.mock('../deepseek/deepseek-api-key-store', () => ({
  hasDeepSeekApiKey: vi.fn(() => false)
}))
vi.mock('../deepinfra/deepinfra-api-key-store', () => ({
  hasDeepInfraApiKey: vi.fn(() => false)
}))

vi.mock('../fireworks/fireworks-credentials-store', () => ({
  hasFireworksCredentials: vi.fn(() => false)
}))

vi.mock('./providers/grok/grok-fetcher', () => ({
  fetchGrokRateLimits: vi.fn()
}))

vi.mock('./providers/grok/grok-auth', () => ({
  readGrokAuthSession: vi.fn(() => ({ status: 'missing' }))
}))

vi.mock('./providers/cursor/cursor-fetcher', () => ({
  fetchCursorRateLimits: vi.fn()
}))

vi.mock('./providers/cursor/cursor-auth', () => ({
  readCursorAuthSession: vi.fn()
}))

vi.mock('./providers/zcode/zcode-usage-fetcher', () => ({ fetchZcodeRateLimits: vi.fn() }))
vi.mock('./providers/muse/muse-usage-fetcher', () => ({ fetchMuseRateLimits: vi.fn() }))

vi.mock('../minimax/minimax-cookie-store', () => ({
  hasMiniMaxSessionCookie: vi.fn(() => false)
}))

vi.mock('../minimax/minimax-api-key-store', () => ({
  hasMiniMaxApiKey: vi.fn(() => false)
}))

describe('RateLimitService fork provider sibling cycle', () => {
  beforeEach(() => {
    resetRateLimitProviderMocks()
    vi.mocked(fetchActiveClaudeRateLimits).mockResolvedValue(okProvider('claude', 7))
    vi.mocked(fetchCodexRateLimits).mockResolvedValue(okProvider('codex', 20))
  })

  it('settles the fork chips within the cycle instead of leaving them fetching', async () => {
    const service = new RateLimitService()
    service.setDeepSeekConfigResolver(() => ({ apiKey: 'sk-fork-cycle-key', source: 'saved' }))
    const pendingDeepSeek = deferred<ProviderRateLimits>()
    vi.mocked(fetchDeepSeekRateLimits).mockImplementationOnce(() => pendingDeepSeek.promise)

    const cycle = service.refresh()
    // Why 12: the fork resolvers are async, so a cycle needs more ticks to reach its generation stamps.
    await flushMicrotasks(12)

    expect((await service.getState()).deepseek?.status).toBe('fetching')

    pendingDeepSeek.resolve(creditsProvider('deepseek', 'balance'))
    await cycle

    const state = await service.getState()
    expect(state.deepseek?.status).toBe('ok')
    expect(state.deepseek?.credits?.amount.units).toBe('42')
  })

  it('never reads a disabled fork provider credentials', async () => {
    const deepSeekResolver = vi.fn(() => ({ apiKey: 'sk-live', source: 'saved' as const }))
    const fireworksResolver = vi.fn(() => ({ apiKey: 'fw-live', accountIdOverride: null }))
    const copilotResolver = vi.fn(() => ({ token: 'ghp_live', enterpriseSlug: '' }))
    const service = new RateLimitService({
      isUsageProviderDisabled: (providerId) =>
        providerId === 'deepseek' || providerId === 'fireworks' || providerId === 'copilot'
    })
    service.setDeepSeekConfigResolver(deepSeekResolver)
    service.setFireworksConfigResolver(fireworksResolver)
    service.setCopilotConfigResolver(copilotResolver)

    await service.refresh()

    expect(deepSeekResolver).not.toHaveBeenCalled()
    expect(fireworksResolver).not.toHaveBeenCalled()
    expect(copilotResolver).not.toHaveBeenCalled()
    expect(readCopilotGhCredentialsForCycle).not.toHaveBeenCalled()
    expect(fetchDeepSeekRateLimits).not.toHaveBeenCalled()
    expect(fetchFireworksRateLimits).not.toHaveBeenCalled()
    expect(fetchCopilotRateLimits).not.toHaveBeenCalled()
    expect((await service.getState()).deepseek).toBeNull()
    expect((await service.getState()).fireworks).toBeNull()
    expect((await service.getState()).copilot).toBeNull()
  })

  it('uses the fork fetchers and fingerprints for per-provider refreshes', async () => {
    const service = new RateLimitService()
    service.setDeepSeekConfigResolver(() => ({ apiKey: 'sk-fork-refresh', source: 'saved' }))
    service.setCopilotConfigResolver(() => ({ token: 'ghp_live', enterpriseSlug: 'acme' }))
    vi.mocked(fetchDeepSeekRateLimits).mockResolvedValue(creditsProvider('deepseek', 'balance'))
    vi.mocked(fetchCopilotRateLimits).mockResolvedValue(okProvider('copilot', 12))

    await service.refreshDeepSeek()
    await service.refreshCopilot()

    expect(fetchDeepSeekRateLimits).toHaveBeenCalledWith({
      apiKey: 'sk-fork-refresh',
      signal: expect.any(AbortSignal)
    })
    expect(fetchCopilotRateLimits).toHaveBeenCalledWith({
      token: 'ghp_live',
      enterpriseSlug: 'acme',
      source: 'enterprise-billing',
      signal: expect.any(AbortSignal)
    })
    const state = await service.getState()
    expect(state.deepseek?.credits?.amount.units).toBe('42')
    expect(state.copilot?.status).toBe('ok')
  })

  it('never reads a disabled fork provider on its own refresh', async () => {
    const deepSeekResolver = vi.fn(() => ({ apiKey: 'sk-live', source: 'saved' as const }))
    const copilotResolver = vi.fn(() => ({ token: 'ghp_live', enterpriseSlug: '' }))
    const service = new RateLimitService({
      isUsageProviderDisabled: (providerId) => providerId === 'deepseek' || providerId === 'copilot'
    })
    service.setDeepSeekConfigResolver(deepSeekResolver)
    service.setCopilotConfigResolver(copilotResolver)

    await service.refreshDeepSeek()
    await service.refreshCopilot()

    expect(deepSeekResolver).not.toHaveBeenCalled()
    expect(copilotResolver).not.toHaveBeenCalled()
    expect(readCopilotGhCredentialsForCycle).not.toHaveBeenCalled()
    expect(fetchDeepSeekRateLimits).not.toHaveBeenCalled()
    expect(fetchCopilotRateLimits).not.toHaveBeenCalled()
  })

  describe('an open Retry-After', () => {
    // Not a multiple of the 15-minute poll cadence, so expiry never coincides with a poll tick.
    const RETRY_AFTER_MS = 40 * 60 * 1000

    function rateLimitedDeepSeek(): ProviderRateLimits {
      return {
        provider: 'deepseek',
        session: null,
        weekly: null,
        updatedAt: Date.now(),
        error: 'DeepSeek balance is rate limited right now',
        status: 'error',
        usageMetadata: {
          failureKind: 'rate-limited',
          source: 'web',
          retryAtMs: Date.now() + RETRY_AFTER_MS
        }
      }
    }

    it('is not asked again by the next poll', async () => {
      vi.useFakeTimers()
      let service: RateLimitService | null = null
      try {
        mockFreshBackgroundProviderFetches()
        vi.mocked(fetchActiveClaudeRateLimits).mockImplementation(async () =>
          okProvider('claude', 3)
        )
        vi.mocked(fetchDeepSeekRateLimits).mockImplementation(async () => rateLimitedDeepSeek())
        service = new RateLimitService()
        service.setDeepSeekConfigResolver(() => ({
          apiKey: 'sk-rate-limited',
          source: 'saved'
        }))
        service.attach(asRateLimitWindow(new FakeRateLimitWindow()))
        service.start()

        await vi.advanceTimersByTimeAsync(15 * 60 * 1000)

        // Why the control: the second cycle did run, and only the gated provider was skipped.
        expect(fetchFireworksRateLimits).toHaveBeenCalledTimes(2)
        expect(fetchDeepSeekRateLimits).toHaveBeenCalledTimes(1)
        expect((await service.getState()).deepseek?.usageMetadata?.failureKind).toBe('rate-limited')
      } finally {
        service?.stop()
        vi.useRealTimers()
      }
    })

    it('expires, so a later poll asks again', async () => {
      vi.useFakeTimers()
      let service: RateLimitService | null = null
      try {
        mockFreshBackgroundProviderFetches()
        vi.mocked(fetchActiveClaudeRateLimits).mockImplementation(async () =>
          okProvider('claude', 3)
        )
        vi.mocked(fetchDeepSeekRateLimits).mockImplementation(async () => rateLimitedDeepSeek())
        service = new RateLimitService()
        service.setDeepSeekConfigResolver(() => ({
          apiKey: 'sk-rate-limited',
          source: 'saved'
        }))
        service.attach(asRateLimitWindow(new FakeRateLimitWindow()))
        service.start()

        // Polls at 15 and 30m are gated; the 45m poll falls after the 40m wait and asks again.
        await vi.advanceTimersByTimeAsync(46 * 60_000)

        expect(fetchDeepSeekRateLimits).toHaveBeenCalledTimes(2)
      } finally {
        service?.stop()
        vi.useRealTimers()
      }
    })

    it('keeps a key saved mid-cycle instead of the old snapshot', async () => {
      vi.useFakeTimers()
      try {
        mockFreshBackgroundProviderFetches()
        const heldClaude = deferred<ProviderRateLimits>()
        let holdClaude = false
        vi.mocked(fetchActiveClaudeRateLimits).mockImplementation(async () =>
          holdClaude ? heldClaude.promise : okProvider('claude', 3)
        )
        vi.mocked(fetchDeepSeekRateLimits).mockImplementation(async () => rateLimitedDeepSeek())
        const service = new RateLimitService()
        service.setDeepSeekConfigResolver(() => ({
          apiKey: 'sk-rate-limited',
          source: 'saved'
        }))
        await service.refresh()

        // Claude is now stale, so the activation plan runs a full, unforced cycle.
        vi.setSystemTime(Date.now() + 6 * 60 * 1000)
        holdClaude = true
        const cycle = service.refreshIfStale()
        await waitForCycleFetch()
        service.invalidateDeepSeekCredentialState()
        heldClaude.resolve(okProvider('claude', 4))
        await cycle

        // Why: the old key's rate-limited snapshot must not overwrite the new key's placeholder.
        expect(fetchDeepSeekRateLimits).toHaveBeenCalledTimes(1)
        expect((await service.getState()).deepseek?.status).toBe('fetching')
        expect((await service.getState()).deepseek?.updatedAt).toBe(0)
      } finally {
        vi.useRealTimers()
      }
    })

    it('is passed by a user-triggered refresh', async () => {
      vi.useFakeTimers()
      try {
        mockFreshBackgroundProviderFetches()
        vi.mocked(fetchDeepSeekRateLimits).mockImplementation(async () => rateLimitedDeepSeek())
        const service = new RateLimitService()
        service.setDeepSeekConfigResolver(() => ({
          apiKey: 'sk-rate-limited',
          source: 'saved'
        }))

        await service.refresh()
        await service.refresh()

        expect(fetchDeepSeekRateLimits).toHaveBeenCalledTimes(2)
      } finally {
        vi.useRealTimers()
      }
    })
  })
})

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { RateLimitService } from '../service/rate-limit-service'
import { fetchActiveClaudeRateLimits } from '../providers/claude/claude-active-usage-fetch'
import {
  asRateLimitWindow,
  FakeRateLimitWindow,
  mockFreshBackgroundProviderFetches,
  okProvider,
  resetRateLimitProviderMocks
} from '../service/rate-limit-service-test-harness'

vi.mock('../providers/claude/claude-active-usage-fetch', () => ({
  fetchActiveClaudeRateLimits: vi.fn()
}))

vi.mock('../providers/claude/claude-managed-account-usage', () => ({
  fetchInactiveClaudeAccountUsage: vi.fn()
}))
vi.mock('../providers/codex/codex-fetcher', () => ({
  consumeCodexRateLimitResetCredit: vi.fn(),
  fetchCodexRateLimits: vi.fn()
}))
vi.mock('../providers/muse/muse-usage-fetcher', () => ({ fetchMuseRateLimits: vi.fn() }))
vi.mock('../providers/mistral-vibe/mistral-vibe-usage-fetcher', () => ({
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
vi.mock('../providers/kimi/kimi-fetcher', () => ({ fetchKimiRateLimits: vi.fn() }))
vi.mock('../providers/opencode-go/opencode-go-usage-source-selection', () => ({
  fetchOpenCodeGoUsage: vi.fn()
}))
vi.mock('../providers/zcode/zcode-usage-fetcher', () => ({ fetchZcodeRateLimits: vi.fn() }))
vi.mock('../providers/minimax/minimax-fetcher', () => ({ fetchMiniMaxRateLimits: vi.fn() }))
vi.mock('../deepseek/deepseek-fetcher', () => ({ fetchDeepSeekRateLimits: vi.fn() }))
vi.mock('../fireworks/fireworks-fetcher', () => ({ fetchFireworksRateLimits: vi.fn() }))
vi.mock('../deepinfra/deepinfra-fetcher', () => ({ fetchDeepInfraRateLimits: vi.fn() }))
vi.mock('../copilot/copilot-fetcher', () => ({ fetchCopilotRateLimits: vi.fn() }))
vi.mock('../copilot/copilot-gh-credentials', () => ({
  resolveGhCopilotCredentials: vi.fn(async () => ({ status: 'gh-missing' })),
  refreshCopilotGhCredentials: vi.fn(async () => ({ status: 'gh-missing' })),
  readCopilotGhCredentialsForCycle: vi.fn(() => null),
  getCachedCopilotGhCredentials: vi.fn(() => null)
}))
vi.mock('../../../main/deepseek/deepseek-api-key-store', () => ({
  hasDeepSeekApiKey: vi.fn(() => false)
}))
vi.mock('../../../main/deepinfra/deepinfra-api-key-store', () => ({
  hasDeepInfraApiKey: vi.fn(() => false)
}))
vi.mock('../../../main/fireworks/fireworks-credentials-store', () => ({
  hasFireworksCredentials: vi.fn(() => false)
}))
vi.mock('../providers/grok/grok-fetcher', () => ({ fetchGrokRateLimits: vi.fn() }))
// Why: upstream restored Gemini usage (18e66d8c22b), so the cycle now reaches its fetcher; the real
// module never settles inside this suite's fake-timer window and stalls every provider behind it.
vi.mock('../providers/gemini/gemini-usage-fetcher', () => ({
  fetchGeminiRateLimits: vi.fn(async () => ({
    provider: 'gemini',
    session: null,
    weekly: null,
    updatedAt: 0,
    error: null,
    status: 'unavailable'
  }))
}))
// Why: upstream made Antigravity usage default-on (8ab71e14123, #54408), so the cycle reaches it
// too; the real fetcher spawns `agy` and would keep both lanes busy for the whole suite.
vi.mock('../providers/antigravity/antigravity-usage-fetcher', () => ({
  fetchAntigravityRateLimits: vi.fn(async () => ({
    provider: 'antigravity',
    session: null,
    weekly: null,
    updatedAt: 0,
    error: null,
    status: 'unavailable'
  }))
}))
vi.mock('../providers/gemini/gemini-usage-fetcher', () => ({
  fetchGeminiRateLimits: vi.fn(async () => ({
    provider: 'gemini',
    session: null,
    weekly: null,
    updatedAt: 0,
    error: null,
    status: 'unavailable'
  }))
}))
// Why: upstream made Antigravity usage default-on (8ab71e14123, #54408), so the timer's cycle now
// reaches it; the real fetcher spawns `agy` and would keep both lanes busy for the whole test.
vi.mock('../providers/antigravity/antigravity-usage-fetcher', () => ({
  fetchAntigravityRateLimits: vi.fn(async () => ({
    provider: 'antigravity',
    session: null,
    weekly: null,
    updatedAt: 0,
    error: null,
    status: 'unavailable'
  }))
}))
vi.mock('../providers/cursor/cursor-fetcher', () => ({ fetchCursorRateLimits: vi.fn() }))
vi.mock('../providers/cursor/cursor-auth', () => ({ readCursorAuthSession: vi.fn() }))
vi.mock('../providers/grok/grok-auth', () => ({
  readGrokAuthSession: vi.fn(() => ({ status: 'missing' }))
}))
vi.mock('../../minimax/minimax-cookie-store', () => ({
  hasMiniMaxSessionCookie: vi.fn(() => false)
}))

/**
 * Upstream pauses the poll unless the window is visible, unminimized *and* focused. A serve-mode host
 * keeps its window hidden, so that rule left a remote host never polling usage at all — its numbers
 * only moved when a session posted a live receipt. The timer polls regardless; this pins it.
 */
describe('usage polling without a focused window', () => {
  beforeEach(() => {
    resetRateLimitProviderMocks()
    mockFreshBackgroundProviderFetches()
    vi.mocked(fetchActiveClaudeRateLimits).mockResolvedValue(okProvider('claude', 12))
  })

  it('polls on the timer while the window is unfocused, hidden and minimized', async () => {
    vi.useFakeTimers()
    let service: RateLimitService | null = null
    try {
      service = new RateLimitService()
      const window = new FakeRateLimitWindow()
      window.focused = false
      window.visible = false
      window.minimized = true
      service.attach(asRateLimitWindow(window))
      const waitForFetchAfter = async (previous: number): Promise<number> => {
        // Why a loop: the cycle awaits dynamic provider imports that resolve on the real event loop,
        // so one microtask drain is not a deterministic bound under a loaded runner.
        for (
          let step = 0;
          step < 40 && vi.mocked(fetchActiveClaudeRateLimits).mock.calls.length <= previous;
          step += 1
        ) {
          await vi.advanceTimersByTimeAsync(30 * 1000)
        }
        return vi.mocked(fetchActiveClaudeRateLimits).mock.calls.length
      }
      service.start({ fetchImmediately: false })

      const afterStartup = await waitForFetchAfter(0)
      expect(afterStartup).toBeGreaterThan(0)

      const afterPoll = await waitForFetchAfter(afterStartup)
      expect(afterPoll).toBeGreaterThan(afterStartup)
    } finally {
      service?.stop()
      vi.useRealTimers()
    }
  })

  it('stops polling once the window is gone', async () => {
    vi.useFakeTimers()
    let service: RateLimitService | null = null
    try {
      service = new RateLimitService()
      service.start({ fetchImmediately: false })
      const before = vi.mocked(fetchActiveClaudeRateLimits).mock.calls.length

      await vi.advanceTimersByTimeAsync(45 * 60 * 1000)
      expect(vi.mocked(fetchActiveClaudeRateLimits).mock.calls.length).toBe(before)
    } finally {
      service?.stop()
      vi.useRealTimers()
    }
  })
})

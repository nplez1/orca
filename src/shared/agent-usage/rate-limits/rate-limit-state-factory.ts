import type { RateLimitState } from './rate-limit-types'

// Why: single source of the empty shape so a new provider field never forces edits at unrelated call sites.
export function createEmptyRateLimitState(overrides: Partial<RateLimitState> = {}): RateLimitState {
  return {
    claude: null,
    codex: null,
    gemini: null,
    opencodeGo: null,
    kimi: null,
    minimax: null,
    grok: null,
    antigravity: null,
    cursor: null,
    copilot: null,
    zcode: null,
    deepseek: null,
    fireworks: null,
    deepinfra: null,
    muse: null,
    mistralVibe: null,
    antigravityUsageConfigured: false,
    minimaxCookieConfigured: false,
    minimaxApiKeyConfigured: false,
    opencodeGoApiKeyConfigured: false,
    deepseekApiKeyConfigured: false,
    fireworksApiKeyConfigured: false,
    deepinfraApiKeyConfigured: false,
    copilotTokenConfigured: false,
    grokAuthConfigured: false,
    cursorAuthConfigured: false,
    copilotAuthConfigured: false,
    zcodePlanApiKeyConfigured: false,
    claudeTarget: { runtime: 'host', wslDistro: null },
    codexTarget: { runtime: 'host', wslDistro: null },
    antigravityTarget: { runtime: 'host', wslDistro: null },
    inactiveClaudeAccounts: [],
    inactiveCodexAccounts: [],
    antigravityAccounts: [],
    ...overrides
  }
}

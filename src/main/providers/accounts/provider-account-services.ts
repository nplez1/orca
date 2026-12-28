/* eslint-disable max-lines -- Why: upstream-owned file from the 2026-12 sync (upstream e7e41da89 has 283 lines, budget 300); the fork's delta takes it to 337. Exempted rather than split, per LOCAL-PATCHES.md section local(lint). */
// Keep Electron imports out: both desktop and orcad bundle these account services.
import { readDeepSeekApiKey } from '../../deepseek/deepseek-api-key-store'
import { readDeepInfraApiKey } from '../../deepinfra/deepinfra-api-key-store'
import { readFireworksCredentials } from '../../fireworks/fireworks-credentials-store'
import { readCopilotCredentials } from '../../copilot-credentials/copilot-credentials-store'
import { refreshCopilotGhCredentials } from '../../rate-limits/copilot/copilot-gh-credentials'
import { readZcodePlanApiKey } from '../../zcode/zcode-plan-api-key-store'
import { setAntigravityAccountSwitchingEnabled } from '../../antigravity/accounts/native-account-host'
import {
  isDisableableUsageProviderId,
  isUsageProviderDisabled
} from '../../../shared/usage-provider-enablement'
import { getClaudeAgentViewService } from '../../claude/agent-view/agent-view-service'
import {
  ensureAgentHookBirthProof,
  pendingAgentHookBirthProof
} from '../../agent-hooks/installation/agent-hook-birth-proof'
import { createAgentViewReconciler } from './provider-agent-view-reconcile'
import type { Store } from '../../persistence/loading-store/store'
import { RateLimitService } from '../../rate-limits/service/rate-limit-service'
import { UsageReadingsStore } from '../../rate-limits/readings/usage-readings-store'
import { CodexRuntimeHomeService } from '../../codex-accounts/runtime-home-service'
import { CodexAccountService } from '../../codex-accounts/service'
import { ClaudeRuntimeAuthService } from '../../claude-accounts/runtime-auth-service'
import { ClaudeAccountService } from '../../claude-accounts/service'
import { getInitialCodexRateLimitTarget } from '../../rate-limits/providers/codex/codex-rate-limit-target'
import { getInitialClaudeRateLimitTarget } from '../../rate-limits/providers/claude/claude-rate-limit-target'
import { resolveKimiHome } from '../../kimi/kimi-runtime-home'
import { resolveLocalAccountUsageTarget } from '../../../shared/agent-accounts/local-account-runtime'
import { resolveCodexRateLimitHomeUnlessStopped } from '../../rate-limits/providers/codex/codex-rate-limit-wsl-home-gate'
import { createAccountRuntimeTargetSettingsSync } from '../../rate-limits/service/account-runtime-target-sync'
import { resolveInactiveCodexAccounts } from '../../rate-limits/inactive-codex-accounts'
import { normalizeClaudeRuntimeSelection } from '../../claude-accounts/selection/runtime-selection'
import { HOST_SYSTEM_DEFAULT_USAGE_IDS } from '../../../shared/agent-accounts/host-system-default-usage'
import type { ClaudeStatusLineRateLimits } from '../../../shared/agent-usage/rate-limits/claude-statusline-rate-limits'
import { getStructuredAgentSessionHost } from '../../native-chat/agent-session-wire/host/structured-agent-session-registry'
import { AGY_HOST_SELECTION } from '../../antigravity/accounts/agy-account-selection'
import { onAntigravityChatAuthChanged } from '../../antigravity/chat/antigravity-chat-route'
import { AntigravityChatAuthConfigSchema } from '../../../shared/agent-accounts/antigravity/antigravity-chat-auth-config'
import { createAntigravityAccountUsageRecorder } from '../../rate-limits/providers/antigravity/antigravity-account-usage'
import {
  installStatusBarUsagePolicySync,
  type ProviderAccountStatusBarVisibilitySource
} from './status-bar-usage-policy-sync'
import { providerLiveUsageAccounts } from './provider-live-usage-accounts'

export type { ProviderAccountStatusBarVisibilitySource }

type ProviderAccountServices = {
  rateLimits: RateLimitService
  codexRuntimeHome: CodexRuntimeHomeService
  codexAccounts: CodexAccountService
  claudeRuntimeAuth: ClaudeRuntimeAuthService
  claudeAccounts: ClaudeAccountService
}

function meteredDisabledKey(disabled: readonly string[] | null | undefined): string {
  return (disabled ?? []).filter(isDisableableUsageProviderId).sort().join(',')
}

export function createProviderAccountServices(
  store: Store,
  options: {
    codexAccountLifecycle?: ConstructorParameters<typeof CodexAccountService>[3]
    setClaudeStatusLineListener: (listener: (event: ClaudeStatusLineRateLimits) => void) => void
    statusBarVisibility?: ProviderAccountStatusBarVisibilitySource
    readingsFilePath?: string
  }
): ProviderAccountServices {
  const agentView = getClaudeAgentViewService()
  const reconcileAgentView = createAgentViewReconciler(store, agentView)
  reconcileAgentView(ensureAgentHookBirthProof(store))
  // Why the probe at construction: the service reads Grok's CLI auth file once
  // while constructing, and a provider the user switched off must be skipped then.
  const rateLimits = new RateLimitService({
    isUsageProviderDisabled: (providerId) =>
      isUsageProviderDisabled(store.getSettings().disabledUsageProviders, providerId)
  })
  if (options.readingsFilePath) {
    rateLimits.setReadingsStore(new UsageReadingsStore(options.readingsFilePath))
  }
  const accountSwitchingEnabled = () => true
  rateLimits.setLiveUsageAccountResolver(providerLiveUsageAccounts(() => store.getSettings()))
  rateLimits.setAccountUsageDeltasEnabled(accountSwitchingEnabled)
  // Read without the being-saved guard: the change event fires once the new method is committed.
  rateLimits.followAntigravityChatBilling(() => {
    const method = AntigravityChatAuthConfigSchema.safeParse(
      store.getSettings().antigravityChatAuth
    ).data?.method
    return method === 'gemini-api-key' || method === 'agent-platform' ? method : undefined
  }, onAntigravityChatAuthChanged)
  setAntigravityAccountSwitchingEnabled(accountSwitchingEnabled)
  const codexRuntimeHome = new CodexRuntimeHomeService(store)
  const codexAccounts = new CodexAccountService(store, rateLimits, codexRuntimeHome, {
    ...options.codexAccountLifecycle,
    // Reauthenticating a managed Codex account rewrites auth.json in place; recycle stale app-servers.
    onAccountReauthenticated: async (account) => {
      try {
        await options.codexAccountLifecycle?.onAccountReauthenticated?.(account)
      } catch (error: unknown) {
        console.warn('[accounts] Codex reauthentication lifecycle hook failed:', error)
      }
      try {
        const [
          { retireCodexAuthForHome },
          { releaseIdleChatsOnOtherAccount },
          { normalizeRuntimePathForComparison }
        ] = await Promise.all([
          import('../../codex/structured/launch/codex-auth-retirement'),
          import('../../native-chat/agent-session-wire/host/structured-agent-session-account-switch'),
          import('../../../shared/file-access/cross-platform-path')
        ])
        retireCodexAuthForHome(account.codexHome, account.accountId)
        const targetHome = normalizeRuntimePathForComparison(account.codexHome)
        await releaseIdleChatsOnOtherAccount(
          getStructuredAgentSessionHost(),
          'codex',
          () => true,
          (homePath) => normalizeRuntimePathForComparison(homePath) === targetHome
        )
      } catch (error: unknown) {
        console.warn('[accounts] Failed to recycle Codex chats after reauthentication:', error)
      }
    }
  })
  const claudeRuntimeAuth = new ClaudeRuntimeAuthService(store)
  const claudeAccounts = new ClaudeAccountService(store, rateLimits, claudeRuntimeAuth)
  // Chats' agents (a bot's too) keep the account they launched with: idle ones restart on the new one.
  claudeAccounts.onSelectionApplied((committed) => {
    void import('../../native-chat/agent-session-wire/host/structured-agent-session-account-switch')
      .then(({ releaseIdleChatsOnOtherAccount }) =>
        releaseIdleChatsOnOtherAccount(getStructuredAgentSessionHost(), 'claude', committed)
      )
      .catch((error: unknown) => {
        console.warn('[accounts] Failed to release idle chats after Claude account switch:', error)
      })
  })
  // agy's saved accounts swap its one login, which a chat's running agy keeps: same as above, and
  // a chat still running a turn on the previous account says so.
  AGY_HOST_SELECTION.onChanged((committed) => {
    void import('../../native-chat/agent-session-wire/host/structured-agent-session-saved-account-switch')
      .then(({ moveChatsToSelectedAccount }) =>
        moveChatsToSelectedAccount(
          getStructuredAgentSessionHost(),
          'antigravity',
          AGY_HOST_SELECTION,
          committed
        )
      )
      .catch((error: unknown) => {
        console.warn('[accounts] Failed to move chats after Antigravity account switch:', error)
      })
  })
  AGY_HOST_SELECTION.onChatNotMoved((chat) => {
    void import('../../native-chat/agent-session-wire/host/structured-agent-session-saved-account-switch')
      .then(({ noteChatNotMovedToAccount }) =>
        noteChatNotMovedToAccount(getStructuredAgentSessionHost(), {
          ...chat,
          to: AGY_HOST_SELECTION.label(chat.to)
        })
      )
      .catch((error: unknown) => {
        console.warn('[accounts] Failed to note unmoved chat after account switch:', error)
      })
  })
  // Background quota polls must not boot stopped distros; user-driven resets may prepare them.
  rateLimits.setCodexHomePathResolver((target) =>
    resolveCodexRateLimitHomeUnlessStopped(codexRuntimeHome, target)
  )
  rateLimits.setCodexFetchTarget(getInitialCodexRateLimitTarget(store.getSettings()))
  // Read credentials where Kimi’s CLI refreshes its token, including WSL (#12370).
  rateLimits.setKimiHomeResolver(() =>
    resolveKimiHome(resolveLocalAccountUsageTarget(store.getSettings()))
  )
  rateLimits.setAntigravityFetchTarget(resolveLocalAccountUsageTarget(store.getSettings()))
  rateLimits.setAntigravityAccountUsageRecorder(createAntigravityAccountUsageRecorder())
  rateLimits.setClaudeFetchTarget(getInitialClaudeRateLimitTarget(store.getSettings()))
  const syncAccountRuntimeTargets = createAccountRuntimeTargetSettingsSync(
    rateLimits,
    store.getSettings()
  )
  let meteredDisabled = meteredDisabledKey(store.getSettings().disabledUsageProviders)
  const refreshUsageAfterChange = (failure: string): void => {
    void rateLimits.refresh().catch((error: unknown) => console.warn(failure, error))
  }
  store.onSettingsChanged((updates, settings) => {
    const nextMeteredDisabled = meteredDisabledKey(settings.disabledUsageProviders)
    const meteredDisabledChanged = nextMeteredDisabled !== meteredDisabled
    meteredDisabled = nextMeteredDisabled
    reconcileAgentView(pendingAgentHookBirthProof(), settings)
    if (
      'agentHookAdmission' in updates ||
      'agentStatusHooksEnabled' in updates ||
      'disabledTuiAgents' in updates
    ) {
      claudeRuntimeAuth.router.resumeDeferredHooks()
    }
    if (
      'disabledTuiAgents' in updates ||
      'claudeManagedAccounts' in updates ||
      'codexManagedAccounts' in updates ||
      'geminiCliOAuthEnabled' in updates
    ) {
      rateLimits.reconcileProviderUsage()
    }
    if (updates.claudeOAuthUsageEnabled === false) {
      rateLimits.discardClaudeOAuthUsage()
    } else if (updates.claudeOAuthUsageEnabled === true) {
      void rateLimits
        .getState()
        .then((state) => rateLimits.refreshClaudeForTarget(state.claudeTarget))
        .catch((error: unknown) => {
          console.warn(
            '[rate-limits] Failed to refresh Claude usage after enabling polling:',
            error
          )
        })
    }
    if (updates.geminiCliOAuthEnabled === true) {
      void rateLimits.refresh().catch((error: unknown) => {
        console.warn('[rate-limits] Failed to refresh Gemini usage after enabling it:', error)
      })
    }
    // Auto runtime selection remains live as provider settings change.
    void syncAccountRuntimeTargets(updates, settings).catch((error) =>
      console.warn('[rate-limits] Failed to apply account runtime target:', error)
    )
    if ('opencodeSessionCookie' in updates || 'opencodeWorkspaceId' in updates) {
      rateLimits.invalidateOpenCodeGoCredentialState()
      refreshUsageAfterChange(
        '[rate-limits] Failed to refresh OpenCode Go usage after a settings change:'
      )
    }
    // Why: enabling or disabling a provider must take effect without waiting for the
    // next poll window, and a re-enabled Grok needs its CLI auth re-read.
    if (meteredDisabledChanged) {
      rateLimits.initializeUsageProviderReads()
      // Why: the gh probe result is cached, so a re-enabled Copilot must not wait
      // for a restart before its next cycle sees the sign-in again.
      if (!isUsageProviderDisabled(settings.disabledUsageProviders, 'copilot')) {
        void refreshCopilotGhCredentials()
      }
      refreshUsageAfterChange(
        '[rate-limits] Failed to refresh after a provider enable/disable change:'
      )
    }
    // Why: these three pick the MiniMax host and quota bucket, so a stale snapshot from the
    // previous endpoint would otherwise sit in the status bar until the next poll.
    if (
      'minimaxEndpoint' in updates ||
      'minimaxGroupId' in updates ||
      'minimaxUsageModels' in updates
    ) {
      rateLimits.invalidateMiniMaxCredentialState()
      refreshUsageAfterChange(
        '[rate-limits] Failed to refresh MiniMax usage after a settings change:'
      )
    }
    // Clear quota data from the old GLM Coding Plan site before the next poll.
    if ('zcodePlanSite' in updates) {
      rateLimits.invalidateZcodeCredentialState()
      void import('../../native-chat/agent-model-catalog/agent-model-catalog-store')
        .then(({ agentModelCatalogStore }) => {
          agentModelCatalogStore.expireAgent('zcode')
          agentModelCatalogStore.clearAgentUnavailable('zcode', 'notSignedIn')
        })
        .catch(() => {})
      refreshUsageAfterChange(
        '[rate-limits] Failed to refresh GLM Coding Plan usage after a settings change:'
      )
    }
  })
  rateLimits.setClaudeAuthPreparationResolver((target) =>
    claudeRuntimeAuth.prepareForRateLimitFetch(target)
  )
  // Live statusLine usage avoids OAuth endpoint polling and its 429s.
  options.setClaudeStatusLineListener((event) => {
    rateLimits.ingestLiveClaudeRateLimits(event)
  })
  rateLimits.setOpenCodeGoConfigResolver(
    () => {
      const settings = store.getSettings()
      return {
        sessionCookie: settings.opencodeSessionCookie,
        workspaceIdOverride: settings.opencodeWorkspaceId
      }
    },
    async () =>
      (await import('../../opencode/accounts/opencode-go-api-key-store')).readOpenCodeGoApiKey()
  )
  rateLimits.setMiniMaxConfigResolver(async () => {
    const settings = store.getSettings()
    const { readMiniMaxApiKey } = await import('../../minimax/minimax-api-key-store')
    const apiKey = (await readMiniMaxApiKey()) ?? ''
    const sessionCookie = apiKey
      ? ''
      : ((await (await import('../../minimax/minimax-cookie-store')).readMiniMaxSessionCookie()) ??
        '')
    return {
      sessionCookie,
      groupId: settings.minimaxGroupId,
      models: settings.minimaxUsageModels,
      endpoint: settings.minimaxEndpoint,
      apiKey
    }
  })
  rateLimits.setZcodePlanConfigResolver(async () => ({
    site: store.getSettings().zcodePlanSite ?? 'zai',
    apiKey: (await readZcodePlanApiKey()) ?? ''
  }))
  rateLimits.setDeepSeekConfigResolver(async () => {
    const { apiKey, source } = await readDeepSeekApiKey()
    return { apiKey: apiKey ?? '', source }
  })
  rateLimits.setDeepInfraConfigResolver(async () => ({
    apiKey: (await readDeepInfraApiKey()) ?? ''
  }))
  // Why: readFireworksCredentials throws on an undecryptable file, and letting it
  // throw records a Fireworks-only credential error instead of a silent keyless poll.
  rateLimits.setFireworksConfigResolver(async () => {
    const credentials = await readFireworksCredentials()
    return {
      apiKey: credentials?.apiKey ?? '',
      accountIdOverride: credentials?.accountIdOverride ?? null
    }
  })
  // Why: readCopilotCredentials throws on an undecryptable payload, and letting it
  // throw records a Copilot-only credential error instead of a silent keyless poll.
  rateLimits.setCopilotConfigResolver(async () => {
    const credentials = await readCopilotCredentials()
    return {
      token: credentials?.token ?? '',
      enterpriseSlug: credentials?.enterpriseSlug ?? ''
    }
  })
  // Why warmed at startup: the fetch cycle reads the probe synchronously, so kicking it
  // off here means the first cycle already knows about a usable GitHub CLI sign-in.
  // Why gated: a disabled Copilot must not spawn the `gh auth status` probe at all.
  if (!isUsageProviderDisabled(store.getSettings().disabledUsageProviders, 'copilot')) {
    void refreshCopilotGhCredentials()
  }
  rateLimits.setGeminiCliOAuthEnabledResolver(() => store.getSettings().geminiCliOAuthEnabled)
  rateLimits.setClaudeOAuthUsageEnabledResolver(() => store.getSettings().claudeOAuthUsageEnabled)
  installStatusBarUsagePolicySync(store, rateLimits, options.statusBarVisibility)
  rateLimits.setNetworkProxySettingsResolver(() => store.getSettings())
  rateLimits.setInactiveClaudeAccountsResolver(() => {
    const settings = store.getSettings()
    const selection = normalizeClaudeRuntimeSelection(settings)
    const activeIds = new Set([selection.host, ...Object.values(selection.wsl)].filter(Boolean))
    const inactive = settings.claudeManagedAccounts
      .filter((account) => !activeIds.has(account.id))
      .map((account) => ({
        id: account.id,
        managedAuthRuntime: account.managedAuthRuntime,
        wslDistro: account.wslDistro,
        wslLinuxAuthPath: account.wslLinuxAuthPath
      }))
    // System default has no saved id, so it is read under its own key while a saved host account is selected.
    return selection.host ? [...inactive, { id: HOST_SYSTEM_DEFAULT_USAGE_IDS.claude }] : inactive
  })
  rateLimits.setInactiveCodexAccountsResolver(() =>
    resolveInactiveCodexAccounts(store.getSettings(), (account) =>
      codexRuntimeHome.resolveCodexManagedAccountHomeForInactiveFetch(account)
    )
  )
  // Every host runs the poll timer; ticks fetch only while a window or remote reader watches.
  rateLimits.start({ fetchImmediately: false })
  return { rateLimits, codexRuntimeHome, codexAccounts, claudeRuntimeAuth, claudeAccounts }
}

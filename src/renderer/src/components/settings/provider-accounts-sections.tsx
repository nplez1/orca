/* eslint-disable max-lines -- Why: upstream-owned provider catalog; the fork's remote CLI usage routing rides inside it. */
import type { ReactNode } from 'react'
import type { DisableableUsageProviderId } from '../../../../shared/usage-provider-enablement'
import { ZCODE_PLAN_SITE_CONSOLE_URLS } from '../../../../shared/agent-accounts/usage-credentials/zcode-plan-sites'
import type { RuntimeClientTarget } from '../../../../shared/remote-runtime/host-catalog/runtime-client-target'
import type { RateLimitState } from '../../../../shared/agent-usage/rate-limits/rate-limit-types'
import { translate } from '@/i18n/i18n'
import { createLocalizedCatalog } from '@/i18n/localized-catalog'
import { AgentIcon } from '@/components/agent/icons/AgentIcon'
import {
  ClaudeIcon,
  MiniMaxIcon,
  OpenAIIcon,
  OpenCodeGoIcon
} from '../status-bar/accounts/provider-icons'
import {
  CopilotIcon,
  DeepInfraIcon,
  DeepSeekIcon,
  FireworksIcon
} from '../status-bar/fork-usage-providers'
import type { SettingsSearchEntry } from './search/settings-search'
import type { AccountsPaneSectionModel } from './accounts/accounts-pane-types'
import type { ProviderAccountsIcon } from './ProviderAccountsSection'
import { ProviderHeaderLink } from './ProviderAccountsSection'
import {
  getAccountsCodexSearchEntries,
  getAccountsCopilotSearchEntries,
  getAccountsCursorSearchEntries,
  getAccountsDeepInfraSearchEntries,
  getAccountsDeepSeekSearchEntries,
  getAccountsFireworksSearchEntries,
  getAccountsGrokSearchEntries,
  getAccountsKimiSearchEntries,
  getAccountsMiniMaxSearchEntries,
  getAccountsMuseSearchEntries,
  getAccountsOpencodeSearchEntries,
  getAccountsZcodePlanSearchEntries
} from './accounts/accounts-search'
import { getAccountsClaudeSearchEntries } from './accounts/accounts-claude-search'
import { getAccountsGeminiSearchEntries } from './accounts/accounts-gemini-search'
import type { UsageCredentialHost } from './accounts/usage/usage-credential-host'
import type { UsageHostSettingsModel } from './accounts/usage/use-usage-host-settings'
import { renderClaudeAccountsSection } from './accounts/claude/accounts-pane-claude-section'
import { renderCodexAccountsSection } from './accounts/codex/accounts-pane-codex-section'
import { GeminiCliCredentialsSetting } from './accounts/providers/accounts-pane-gemini-section'
import { renderOpenCodeAccountsSection } from './accounts/providers/accounts-pane-opencode-section'
import {
  MiniMaxAccountsSection,
  getMiniMaxConsoleUrl
} from './accounts/usage/MiniMaxAccountsSection'
import { renderDeepSeekAccountsSection } from './accounts-pane-deepseek-section'
import { renderDeepInfraAccountsSection } from './accounts-pane-deepinfra-section'
import { renderFireworksAccountsSection } from './accounts-pane-fireworks-section'
import { renderCopilotAccountsSection } from './accounts-pane-copilot-section'
import { GrokAccountsSection } from './accounts/providers/GrokAccountsSection'
import { CursorAccountsSection } from './accounts/providers/CursorAccountsSection'
import { RemoteCliUsageAccountsSection } from './accounts/providers/RemoteCliUsageAccountsSection'
import type { RemoteCliUsageProvider } from './accounts/providers/remote-cli-usage-section-copy'
import {
  ZcodePlanAccountsSection,
  resolveZcodePlanSite
} from './accounts/usage/ZcodePlanAccountsSection'

export type ProviderAccountsRemoteCliUsage = {
  environmentId: string
  hostLabel: string
  rateLimits: RateLimitState | null
  loaded: boolean
  onRefreshed: (provider: RemoteCliUsageProvider, next: RateLimitState | null) => void
}

export type ProviderAccountsSectionContext = {
  model: AccountsPaneSectionModel
  accountOwner: RuntimeClientTarget
  accountOwnerKey: string
  accountOwnerPlatform: NodeJS.Platform | null
  usageCredentialHost: UsageCredentialHost
  usageCredentialHostNamed: boolean
  usageHostSettings: UsageHostSettingsModel
  /** Desktop owners read Grok/Cursor/Copilot from local files; a remote owner reads its stream. */
  readsOwnerLocalAccounts: boolean
  remoteCliUsage: ProviderAccountsRemoteCliUsage | null
}

function remoteCliAuthConfigured(
  rateLimits: RateLimitState | null,
  provider: RemoteCliUsageProvider
): boolean {
  if (provider === 'grok') {
    return rateLimits?.grokAuthConfigured === true
  }
  if (provider === 'cursor') {
    return rateLimits?.cursorAuthConfigured === true
  }
  return rateLimits?.copilotAuthConfigured === true
}

function renderCliUsageSection(
  provider: RemoteCliUsageProvider,
  context: ProviderAccountsSectionContext,
  local: ReactNode
): ReactNode {
  const { accountOwnerKey, readsOwnerLocalAccounts, remoteCliUsage } = context
  if (readsOwnerLocalAccounts) {
    return local
  }
  if (!remoteCliUsage) {
    return null
  }
  return (
    <RemoteCliUsageAccountsSection
      key={`${provider}:${accountOwnerKey}`}
      provider={provider}
      environmentId={remoteCliUsage.environmentId}
      hostLabel={remoteCliUsage.hostLabel}
      usage={remoteCliUsage.rateLimits?.[provider] ?? null}
      authConfigured={remoteCliAuthConfigured(remoteCliUsage.rateLimits, provider)}
      loaded={remoteCliUsage.loaded}
      onRefreshed={(next) => remoteCliUsage.onRefreshed(provider, next)}
    />
  )
}

/**
 * One entry per provider in AI Provider Accounts. The pane walks this list instead
 * of enumerating sections by hand, so the header, the usage switch and the
 * search-filtered mount arrive together: a provider cannot be added here without
 * getting a switch, and `provider-accounts-sections.test.ts` holds this list and
 * `USAGE_PROVIDER_IDS` to the same set.
 *
 * Localized per read, not per import: the titles and descriptions are the header
 * copy and the switch's accessible name, so a language change with no reload must
 * retranslate them.
 */
export type ProviderAccountsSectionEntry = {
  id: DisableableUsageProviderId
  /** The provider's display name; also the off notice's subject and the switch label. */
  title: string
  description: string | ((context: ProviderAccountsSectionContext) => string)
  Icon: ProviderAccountsIcon
  searchEntries: () => SettingsSearchEntry[]
  headerAction?: (context: ProviderAccountsSectionContext) => ReactNode
  /** True when the body renders its own AccountProvider header row. */
  selfHeaded?: boolean | ((context: ProviderAccountsSectionContext) => boolean)
  /** Omitted only where the provider has nothing to configure in this pane. */
  renderBody?: (context: ProviderAccountsSectionContext) => ReactNode
}

const DEEPSEEK_CONSOLE_URL = 'https://platform.deepseek.com/usage'
const DEEPINFRA_CONSOLE_URL = 'https://deepinfra.com/dash/billing'
const FIREWORKS_CONSOLE_URL = 'https://app.fireworks.ai/settings/users/api-keys'
const COPILOT_TOKENS_URL = 'https://github.com/settings/tokens?type=beta'
const GROK_CLI_DOCS_URL = 'https://docs.x.ai/build/overview'
const CURSOR_USAGE_DASHBOARD_URL = 'https://cursor.com/dashboard/spending'

const KimiIcon: ProviderAccountsIcon = ({ size }) => <AgentIcon agent="kimi" size={size} />
const GeminiIcon: ProviderAccountsIcon = ({ size }) => <AgentIcon agent="gemini" size={size} />
const GrokIcon: ProviderAccountsIcon = ({ size }) => <AgentIcon agent="grok" size={size} />
const CursorIcon: ProviderAccountsIcon = ({ size }) => <AgentIcon agent="cursor" size={size} />
const ZcodeIcon: ProviderAccountsIcon = ({ size }) => <AgentIcon agent="zcode" size={size} />
const MuseIcon: ProviderAccountsIcon = ({ size }) => <AgentIcon agent="muse" size={size} />

export const getProviderAccountsSections = createLocalizedCatalog(
  (): ProviderAccountsSectionEntry[] => [
    {
      id: 'claude',
      title: translate('auto.components.settings.AccountsPane.26ef4b55be', 'Claude'),
      description: translate(
        'auto.components.settings.AccountsPane.72b36ea174',
        'Optional. Orca can use your normal Claude login; add accounts only if you want quick switching without moving chat sessions.'
      ),
      Icon: ClaudeIcon,
      searchEntries: getAccountsClaudeSearchEntries,
      selfHeaded: true,
      renderBody: ({ model }) => renderClaudeAccountsSection(model)
    },
    {
      id: 'codex',
      title: translate('auto.components.settings.AccountsPane.ef91cfa06b', 'Codex'),
      description: translate(
        'auto.components.settings.AccountsPane.cedfab35ab',
        'Optional. Orca can use your normal Codex login; add accounts only if you want quick switching in Orca.'
      ),
      Icon: OpenAIIcon,
      searchEntries: getAccountsCodexSearchEntries,
      selfHeaded: true,
      renderBody: ({ model }) => renderCodexAccountsSection(model)
    },
    {
      id: 'gemini',
      title: translate('auto.lib.agent.catalog.12e6baa4f7', 'Gemini'),
      // Why this copy: the row keeps the legacy Gemini CLI sign-in; Antigravity owns the agy login.
      description: translate(
        'auto.components.settings.AccountsPane.973741a871',
        'Keep existing Gemini CLI sessions available. Gemini credentials do not sign you into Antigravity.'
      ),
      Icon: GeminiIcon,
      searchEntries: getAccountsGeminiSearchEntries,
      renderBody: ({ model }) => <GeminiCliCredentialsSetting model={model} />
    },
    {
      id: 'opencode-go',
      title: translate('auto.components.settings.AccountsPane.4ac10b4d08', 'OpenCode Go'),
      description: translate(
        'auto.components.settings.AccountsPane.ea631977b5',
        'Configure OpenCode Go provider settings.'
      ),
      Icon: OpenCodeGoIcon,
      searchEntries: getAccountsOpencodeSearchEntries,
      selfHeaded: true,
      renderBody: ({ model }) => renderOpenCodeAccountsSection(model)
    },
    {
      id: 'kimi',
      title: translate('auto.components.settings.ProviderAccountsSection.kimiTitle', 'Kimi'),
      // Why: Kimi has no pane credentials — its sign-in lives in Kimi Code's own home.
      description: translate(
        'auto.components.settings.ProviderAccountsSection.kimiDescription',
        'Usage comes from the Kimi Code sign-in already on this computer; there is nothing to set up here.'
      ),
      Icon: KimiIcon,
      searchEntries: getAccountsKimiSearchEntries
    },
    {
      id: 'minimax',
      title: translate('auto.components.settings.AccountsPane.5d63bbfbec', 'MiniMax'),
      description: translate(
        'auto.components.settings.AccountsPane.usageTracking',
        'Configure MiniMax usage tracking for your account.'
      ),
      Icon: MiniMaxIcon,
      searchEntries: getAccountsMiniMaxSearchEntries,
      selfHeaded: true,
      headerAction: ({ usageHostSettings }) => (
        <ProviderHeaderLink
          href={getMiniMaxConsoleUrl(usageHostSettings.settings)}
          label={translate('auto.components.settings.AccountsPane.0d8e77bc40', 'Open console')}
        />
      ),
      renderBody: ({
        model,
        accountOwnerKey,
        usageCredentialHost,
        usageCredentialHostNamed,
        usageHostSettings
      }) => (
        <MiniMaxAccountsSection
          key={`minimax:${accountOwnerKey}`}
          host={usageCredentialHost}
          hostNamed={usageCredentialHostNamed}
          usageSettings={usageHostSettings}
          miniMaxRateLimits={model.isRemoteAccountScope ? null : model.miniMaxRateLimits}
          recordFeatureInteraction={model.recordFeatureInteraction}
        />
      )
    },
    {
      id: 'deepseek',
      title: translate(
        'auto.components.settings.accounts.pane.deepseek.section.28c8b91c5d',
        'DeepSeek'
      ),
      description: translate(
        'auto.components.settings.accounts.pane.deepseek.section.53ce175669',
        'Configure DeepSeek usage tracking for your account.'
      ),
      Icon: DeepSeekIcon,
      searchEntries: getAccountsDeepSeekSearchEntries,
      headerAction: () => (
        <ProviderHeaderLink
          href={DEEPSEEK_CONSOLE_URL}
          label={translate(
            'auto.components.settings.accounts.pane.deepseek.section.47e631f32d',
            'Open console'
          )}
        />
      ),
      renderBody: ({ model }) => renderDeepSeekAccountsSection(model)
    },
    {
      id: 'deepinfra',
      title: translate(
        'auto.components.settings.provider.accounts.sections.6e1589baaa',
        'DeepInfra'
      ),
      description: translate(
        'auto.components.settings.provider.accounts.sections.03b0e64fb2',
        'Configure DeepInfra usage tracking for your account.'
      ),
      Icon: DeepInfraIcon,
      searchEntries: getAccountsDeepInfraSearchEntries,
      headerAction: () => (
        <ProviderHeaderLink
          href={DEEPINFRA_CONSOLE_URL}
          label={translate(
            'auto.components.settings.provider.accounts.sections.cd68b9654d',
            'Open console'
          )}
        />
      ),
      renderBody: ({ model }) => renderDeepInfraAccountsSection(model)
    },
    {
      id: 'fireworks',
      title: translate(
        'auto.components.settings.accounts.pane.fireworks.section.51bcc16ae3',
        'Fireworks.ai'
      ),
      description: translate(
        'auto.components.settings.accounts.pane.fireworks.section.5f31aaba69',
        'Configure Fireworks.ai usage tracking for your account.'
      ),
      Icon: FireworksIcon,
      searchEntries: getAccountsFireworksSearchEntries,
      headerAction: () => (
        <ProviderHeaderLink
          href={FIREWORKS_CONSOLE_URL}
          label={translate(
            'auto.components.settings.accounts.pane.fireworks.section.d8c675f9f0',
            'Open console'
          )}
        />
      ),
      renderBody: ({ model }) => renderFireworksAccountsSection(model)
    },
    {
      id: 'copilot',
      title: translate(
        'auto.components.settings.accounts.pane.copilot.section.dc3eaf8d70',
        'GitHub Copilot'
      ),
      description: translate(
        'auto.components.settings.accounts.pane.copilot.section.ed307672cd',
        'Configure GitHub Copilot usage tracking for your account.'
      ),
      Icon: CopilotIcon,
      searchEntries: getAccountsCopilotSearchEntries,
      selfHeaded: (context) => !context.readsOwnerLocalAccounts,
      headerAction: () => (
        <ProviderHeaderLink
          href={COPILOT_TOKENS_URL}
          label={translate(
            'auto.components.settings.accounts.pane.copilot.section.f8bb20c24c',
            'Open console'
          )}
        />
      ),
      renderBody: (context) =>
        renderCliUsageSection('copilot', context, renderCopilotAccountsSection(context.model))
    },
    {
      id: 'grok',
      title: translate('auto.components.settings.GrokAccountsSection.a1b2c3d4e5', 'Grok (xAI)'),
      description: translate(
        'auto.components.settings.GrokAccountsSection.f6e5d4c3b2',
        'Shows weekly credit usage from your Grok CLI sign-in (session file ~/.grok/auth.json).'
      ),
      Icon: GrokIcon,
      searchEntries: getAccountsGrokSearchEntries,
      selfHeaded: true,
      headerAction: () => (
        <ProviderHeaderLink
          href={GROK_CLI_DOCS_URL}
          label={translate(
            'auto.components.settings.GrokAccountsSection.0d8e77bc40',
            'Grok CLI docs'
          )}
        />
      ),
      renderBody: (context) =>
        renderCliUsageSection('grok', context, <GrokAccountsSection key="grok" />)
    },
    {
      id: 'cursor',
      title: translate('auto.components.settings.CursorAccountsSection.title', 'Cursor'),
      description: translate(
        'auto.components.settings.CursorAccountsSection.subtitle',
        'Shows your Cursor plan usage from the sign-in already on this computer. Orca only reads it — it never changes your Cursor login.'
      ),
      Icon: CursorIcon,
      searchEntries: getAccountsCursorSearchEntries,
      selfHeaded: true,
      headerAction: () => (
        <ProviderHeaderLink
          href={CURSOR_USAGE_DASHBOARD_URL}
          label={translate(
            'auto.components.settings.CursorAccountsSection.dashboardLink',
            'Cursor dashboard'
          )}
        />
      ),
      renderBody: (context) =>
        renderCliUsageSection('cursor', context, <CursorAccountsSection key="cursor" />)
    },
    {
      id: 'zcode',
      title: translate(
        'auto.components.settings.ZcodePlanAccountsSection.title',
        'GLM Coding Plan'
      ),
      description: translate(
        'auto.components.settings.ZcodePlanAccountsSection.subtitle',
        'Track Z.AI or Zhipu (BigModel) GLM Coding Plan usage in the status bar. Save the plan API key here — no ZCode CLI setup needed.'
      ),
      Icon: ZcodeIcon,
      searchEntries: getAccountsZcodePlanSearchEntries,
      selfHeaded: true,
      headerAction: ({ usageCredentialHost, usageHostSettings }) => {
        const site = resolveZcodePlanSite(usageHostSettings, usageCredentialHost)
        return site ? (
          <ProviderHeaderLink
            href={ZCODE_PLAN_SITE_CONSOLE_URLS[site]}
            label={translate(
              'auto.components.settings.ZcodePlanAccountsSection.consoleLink',
              'Get API key'
            )}
          />
        ) : null
      },
      renderBody: ({
        accountOwnerKey,
        usageCredentialHost,
        usageCredentialHostNamed,
        usageHostSettings
      }) => (
        <ZcodePlanAccountsSection
          key={`zcode:${accountOwnerKey}`}
          host={usageCredentialHost}
          hostNamed={usageCredentialHostNamed}
          usageSettings={usageHostSettings}
        />
      )
    },
    {
      id: 'muse',
      title: translate('auto.lib.agent.catalog.muse_label', 'Muse'),
      // Why no body: Muse quota comes from the Muse CLI's own sign-in.
      description: translate(
        'settings.appearance.statusBar.museToggleDescription',
        'Show Muse subscription quota from the Muse CLI.'
      ),
      Icon: MuseIcon,
      searchEntries: getAccountsMuseSearchEntries
    }
  ]
)

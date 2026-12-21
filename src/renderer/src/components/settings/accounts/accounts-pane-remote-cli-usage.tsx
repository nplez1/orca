import type { ReactNode } from 'react'
import type { RateLimitState } from '../../../../../shared/agent-usage/rate-limits/rate-limit-types'
import { RemoteCliUsageAccountsSection } from './providers/RemoteCliUsageAccountsSection'
import type { RemoteCliUsageProvider } from './providers/remote-cli-usage-section-copy'

export type RemoteUsageRefreshProvider = 'grok' | 'cursor' | 'copilot' | 'mistral-vibe'

export type ProviderAccountsRemoteCliUsage = {
  environmentId: string
  hostLabel: string
  rateLimits: RateLimitState | null
  loaded: boolean
  onRefreshed: (provider: RemoteUsageRefreshProvider, next: RateLimitState | null) => void
}

type RemoteCliUsageContext = {
  accountOwnerKey: string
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

export function renderCliUsageSection(
  provider: RemoteCliUsageProvider,
  context: RemoteCliUsageContext,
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

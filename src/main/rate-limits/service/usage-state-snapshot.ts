import type { ActiveReadings } from './active-readings'
import type { AntigravityUsage } from './antigravity-usage'
import type { ClaudeUsageAccount } from './claude-usage-account'
import type { CodexUsageAccount } from './codex-usage-account'
import { listInactiveUsage } from './inactive-account-readings'
import type { InactiveClaudeUsage } from './inactive-claude-usage'
import type { InactiveCodexUsage } from './inactive-codex-usage'
import type { ProviderUsageGate } from './provider-usage-gate'
import { withoutExpiredMuseWeekly } from './service-muse-usage-fetch'
import { disabledUsageProviderFlagOverrides } from '../../../shared/usage-providers/usage-provider-readouts'
import { resolveUsageProviderPresence } from '../fork/usage-provider-presence'
import type { SiblingProviders } from './sibling-providers/sibling-providers'
import type { AccountStreamUsage, UsageStatePublisher } from './usage-state-publisher'

/** Everything clients see, gathered from its owners. */
export async function readUsageState(parts: {
  readings: ActiveReadings
  publisher: UsageStatePublisher
  claude: ClaudeUsageAccount
  codex: CodexUsageAccount
  inactiveClaude: InactiveClaudeUsage
  inactiveCodex: InactiveCodexUsage
  antigravity: AntigravityUsage
  siblings: SiblingProviders
  gate: ProviderUsageGate
}): Promise<AccountStreamUsage> {
  const { readings, publisher, claude, codex, inactiveClaude, inactiveCodex, siblings, gate } =
    parts
  // Why: a switched-off provider must report false without its store being touched.
  const disabled = gate.disabledUsageProviderIds()
  const presence = await resolveUsageProviderPresence(disabled)
  const { accounts, billing, inactive } = parts.antigravity
  inactiveClaude.prune()
  inactiveCodex.prune()
  return {
    usageRevision: publisher.deltas.revision,
    rateLimits: {
      ...readings.current,
      muse: withoutExpiredMuseWeekly(readings.current.muse),
      antigravity: billing.published(),
      ...presence,
      opencodeGoApiKeyConfigured: disabled.has('opencode-go')
        ? false
        : siblings.openCodeGo.apiKeyConfigured,
      grokAuthConfigured: siblings.grok.authConfigured && !disabled.has('grok'),
      cursorAuthConfigured: siblings.cursor.authConfigured,
      cursorStatusRevision: siblings.cursor.statusRevision,
      copilotAuthConfigured: siblings.copilot.authConfigured,
      ...disabledUsageProviderFlagOverrides(disabled),
      claudeTarget: claude.target,
      codexTarget: codex.target,
      antigravityTarget: accounts.target,
      inactiveClaudeAccounts: listInactiveUsage(inactiveClaude.cache, inactiveClaude.fetching),
      inactiveCodexAccounts: listInactiveUsage(inactiveCodex.cache, inactiveCodex.fetching),
      antigravityAccounts: accounts.list,
      inactiveAntigravityReads: inactive.publishedReads()
    }
  }
}

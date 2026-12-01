import { getCachedCopilotGhCredentials } from '../copilot/copilot-gh-credentials'
import { hasCopilotCredentials } from '../../copilot-credentials/copilot-credentials-store'
import { hasDeepInfraApiKey } from '../../deepinfra/deepinfra-api-key-store'
import { hasDeepSeekApiKey } from '../../deepseek/deepseek-api-key-store'
import { hasFireworksCredentials } from '../../fireworks/fireworks-credentials-store'
import { hasMiniMaxApiKey } from '../../minimax/minimax-api-key-store'
import { hasMiniMaxSessionCookie } from '../../minimax/minimax-cookie-store'
import { hasZcodePlanApiKey } from '../../zcode/zcode-plan-api-key-store'
import type { DisableableUsageProviderId } from '../../../shared/usage-provider-enablement'

/**
 * Credential-presence flags for `getState()`.
 *
 * Why these live in main: the credentials are files, not GlobalSettings, so only the main
 * process can tell the renderer a provider is set up before its first fetch lands. A
 * switched-off provider reports false without its store being touched.
 */
export async function resolveUsageProviderPresence(
  disabled: ReadonlySet<DisableableUsageProviderId>
): Promise<{
  minimaxCookieConfigured: boolean
  minimaxApiKeyConfigured: boolean
  zcodePlanApiKeyConfigured: boolean
  deepseekApiKeyConfigured: boolean
  fireworksApiKeyConfigured: boolean
  deepinfraApiKeyConfigured: boolean
  copilotTokenConfigured: boolean
}> {
  // A presence flag that reads from disk must not read at all for a switched-off provider.
  const absentWhen = (
    provider: DisableableUsageProviderId,
    read: () => Promise<boolean>
  ): Promise<boolean> => (disabled.has(provider) ? Promise.resolve(false) : read())
  const [
    minimaxCookieConfigured,
    minimaxApiKeyConfigured,
    zcodePlanApiKeyConfigured,
    deepseekApiKeyConfigured,
    fireworksApiKeyConfigured,
    deepinfraApiKeyConfigured,
    copilotCredentialsConfigured
  ] = await Promise.all([
    absentWhen('minimax', hasMiniMaxSessionCookie),
    absentWhen('minimax', hasMiniMaxApiKey),
    absentWhen('zcode', hasZcodePlanApiKey),
    absentWhen('deepseek', hasDeepSeekApiKey),
    absentWhen('fireworks', hasFireworksCredentials),
    absentWhen('deepinfra', hasDeepInfraApiKey),
    absentWhen('copilot', hasCopilotCredentials)
  ])
  return {
    minimaxCookieConfigured,
    minimaxApiKeyConfigured,
    zcodePlanApiKeyConfigured,
    deepseekApiKeyConfigured,
    fireworksApiKeyConfigured,
    deepinfraApiKeyConfigured,
    // Why the `gh` fallback: a test harness stubs the Copilot config resolver, but the CLI
    // sign-in the renderer has already seen still counts as a configured token.
    copilotTokenConfigured: disabled.has('copilot')
      ? false
      : copilotCredentialsConfigured || getCachedCopilotGhCredentials()?.status === 'ok'
  }
}

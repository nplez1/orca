/* eslint-disable max-lines -- Why: upstream-owned file from the 2026-12 sync (upstream e7e41da89 has 188 lines, budget 300); the fork's delta takes it to 314. Exempted rather than split, per LOCAL-PATCHES.md section local(lint). */
import type {
  ProviderRateLimits,
  UsageRateLimitFailureKind,
  UsageRateLimitMetadata
} from '../../../../shared/agent-usage/rate-limits/rate-limit-types'
import {
  refreshClaudeOAuthCredentials,
  type ClaudeOAuthRefreshOutcome
} from '../../../claude-accounts/claude-oauth-token-refresh'
import {
  readClaudeOAuthCredentials,
  type ClaudeOAuthCredentialReadResult,
  resolveClaudeOAuthCredentialReadOptions
} from './claude-oauth-credentials'
import { fetchClaudeOAuthUsage } from './claude-oauth-usage-request'
import { classifyClaudeOAuthUsageError } from './claude-usage-error-classification'
import { OAuthUsageError } from './claude-oauth-usage-error'
import type { ClaudeRateLimitFetchOptions } from './claude-usage-fetch-options'
import {
  abortedClaudeRateLimitResult,
  CLAUDE_NON_SUBSCRIPTION_USAGE_MESSAGE,
  makeClaudeUsageResult
} from './claude-usage-result'
import { CLAUDE_PROFILE_MISSING_MESSAGE } from '../../../../shared/agent-accounts/claude/claude-profile-routing'
import { CLAUDE_ACCOUNT_NEEDS_SIGN_IN_MESSAGE } from '../../../../shared/agent-accounts/claude/claude-sign-in-link'
import { withUsageReadingAccount } from '../usage-reading-account'
import {
  claudeUsageEndpointGatedResult,
  openEndpointRetryAtMs,
  readActiveClaudeUsageFromProbe
} from '../../fork/claude-active-usage-probe'
import { resolveLoginShellEnvironment } from '../../../shell-environment/login-shell-environment'
import { findCopiedSystemDefaultMismatch } from './claude-copied-system-default'
import { claudeUsesNonSubscriptionAuth } from './claude-non-subscription-auth'
import * as A from './claude-usage-admission'
import * as H from './claude-usage-holds'

const SIGN_IN_AGAIN = 'Sign in again to use this account.'

// fork-comment-ok: which refusals a probe turn can outlast (local(usage)).
/**
 * Only transient refusals: a throttle or a server fault clears, so a turn spent now buys a reading.
 * `missing-scope`, `network` and `unknown` would otherwise spend a billed turn on every poll forever,
 * and `missing-scope` is permanent for a `claude setup-token` login.
 */
const PROBE_ANSWERS_FAILURE: ReadonlySet<UsageRateLimitFailureKind> = new Set([
  'rate-limited',
  'server'
])

function emitAdmissionOutcome(
  options: ClaudeRateLimitFetchOptions | undefined,
  outcome: H.ClaudeUsageAdmissionOutcome,
  retryAtMs?: number
): void {
  options?.onAdmissionOutcome?.(outcome, retryAtMs)
}

/**
 * Usage observes the account and never refreshes on a timer.
 *
 * A server-rejected token is the one signal that a stored refresh token is worth spending, and
 * the exchange is the only way usage recovers on a machine where Claude itself never runs.
 */
export async function fetchActiveClaudeRateLimits(
  options?: ClaudeRateLimitFetchOptions
): Promise<ProviderRateLimits> {
  // Name the login a reading came from so its plan and errors never follow another account's.
  return withUsageReadingAccount(
    await readActiveClaudeRateLimits(options),
    options?.authPreparation?.readingAccount
  )
}

async function readActiveClaudeRateLimits(
  options?: ClaudeRateLimitFetchOptions
): Promise<ProviderRateLimits> {
  const usageError = options?.authPreparation?.usageError
  if (usageError) {
    return makeClaudeUsageResult('error', usageError, {
      failureKind:
        usageError === CLAUDE_PROFILE_MISSING_MESSAGE ||
        usageError === CLAUDE_ACCOUNT_NEEDS_SIGN_IN_MESSAGE
          ? 'missing-credentials'
          : 'usage-unavailable',
      attemptedSources: []
    })
  }
  if (options?.signal?.aborted) {
    return abortedClaudeRateLimitResult()
  }
  const [auth, prov] = [options?.authPreparation, options?.authPreparation?.provenance ?? 'system']
  const [home, credOpts] = [
    H.resolveClaudeUsageHomeKey(auth),
    resolveClaudeOAuthCredentialReadOptions(auth)
  ]
  const credentials = await A.readClaudeCredentialsShared(
    JSON.stringify(credOpts ?? null),
    (s) => readClaudeOAuthCredentials(credOpts, s),
    options?.signal
  )
  if (!credentials || options?.signal?.aborted) {
    return abortedClaudeRateLimitResult()
  }
  const metadata = {
    credentialSource: credentials.source,
    authProvenance: options?.authPreparation?.provenance ?? 'system'
  }
  // fork-comment-ok: fork-only source ordering; see LOCAL-PATCHES.md `local(usage)`.
  // Why the endpoint is asked before the CLI probe: the endpoint is the sanctioned source and the
  // only one carrying `fableWeekly` / `extraUsage` / `monthly`, so a healthy endpoint must not be
  // shadowed. The probe answers when the endpoint cannot — held by its own Retry-After, or refused.
  const gatedRetryAtMs = openEndpointRetryAtMs(options)
  const hold = H.checkClaudeRateLimitHold(home)
  // fork-comment-ok: an API-key account has no plan, so a turn spent here would be billed for a reading it cannot produce.
  if (
    (gatedRetryAtMs !== null || hold !== null) &&
    (credentials.token || credentials.hasRefreshableCredentials)
  ) {
    const probed = await readActiveClaudeUsageFromProbe(options, undefined, probeToken(credentials))
    if (probed) {
      return gatedRetryAtMs === null && hold
        ? {
            ...probed,
            usageMetadata: { ...probed.usageMetadata, retryAtMs: hold.retryAtMs }
          }
        : probed
    }
    if (options?.signal?.aborted) {
      return abortedClaudeRateLimitResult()
    }
  }
  if (hold) {
    emitAdmissionOutcome(options, 'cached-429-hold', hold.retryAtMs)
    return makeClaudeUsageResult('error', hold.message, {
      authProvenance: prov,
      failureKind: 'rate-limited',
      attemptedSources: ['oauth'],
      retryAtMs: hold.retryAtMs
    })
  }
  // System Default without login may be an API-key/non-Claude user, not a signed-out account.
  if (
    !credentials.token &&
    !credentials.unavailable &&
    !credentials.hasRefreshableCredentials &&
    !credentials.hasSubscriptionRecord &&
    metadata.authProvenance === 'system'
  ) {
    if (options?.authPreparation?.runtime !== 'wsl') {
      const loginEnv = await resolveLoginShellEnvironment({ cachedOnly: true }).catch(() => null)
      if (
        loginEnv?.CLAUDE_CODE_OAUTH_TOKEN?.trim() ||
        process.env.CLAUDE_CODE_OAUTH_TOKEN?.trim()
      ) {
        return makeClaudeUsageResult('error', 'Claude usage updates the next time Claude runs.', {
          ...metadata,
          failureKind: 'missing-scope',
          attemptedSources: []
        })
      }
      if (await claudeUsesNonSubscriptionAuth(options?.authPreparation?.configDir)) {
        return makeClaudeUsageResult('error', CLAUDE_NON_SUBSCRIPTION_USAGE_MESSAGE, {
          ...metadata,
          failureKind: 'usage-unavailable',
          attemptedSources: [],
          apiKeyBilling: true
        })
      }
    }
    return makeClaudeUsageResult('unavailable', CLAUDE_NON_SUBSCRIPTION_USAGE_MESSAGE, {
      ...metadata,
      failureKind: 'missing-credentials',
      attemptedSources: []
    })
  }
  if (credentials.unavailable) {
    return makeClaudeUsageResult('error', 'Claude usage is unavailable.', {
      ...metadata,
      failureKind: 'keychain-unavailable',
      attemptedSources: []
    })
  }
  if (credentials.token) {
    return readClaudeUsage(credentials.token, credentials, metadata, options)
  }
  if (!credentials.hasRefreshableCredentials) {
    return makeClaudeUsageResult('error', SIGN_IN_AGAIN, {
      ...metadata,
      failureKind: 'missing-credentials',
      attemptedSources: []
    })
  }
  const refreshGateMs = openEndpointRetryAtMs(options)
  if (refreshGateMs !== null) {
    return claudeUsageEndpointGatedResult(metadata, refreshGateMs)
  }
  // Why: a stored refresh token is the login; exchange it before asking for a sign-in.
  const outcome = await refreshStoredClaudeLogin(credentials, null)
  if (options?.signal?.aborted) {
    return abortedClaudeRateLimitResult()
  }
  if (outcome.status !== 'refreshed') {
    return refreshFailureResult(outcome, metadata)
  }
  return readClaudeUsage(outcome.accessToken, credentials, metadata, options, outcome.exchanged)
}

/** Fetch usage, and on a refused token spend the stored refresh token before reporting failure. */
async function readClaudeUsage(
  token: string,
  credentials: ClaudeOAuthCredentialReadResult,
  metadata: UsageRateLimitMetadata,
  options: ClaudeRateLimitFetchOptions | undefined,
  refreshedAlready = false
): Promise<ProviderRateLimits> {
  const gatedRetryAtMs = openEndpointRetryAtMs(options)
  if (gatedRetryAtMs !== null) {
    return claudeUsageEndpointGatedResult(metadata, gatedRetryAtMs)
  }
  if (metadata.authProvenance === 'system' && options?.authPreparation?.runtime !== 'wsl') {
    const copiedMismatch = await findCopiedSystemDefaultMismatch(credentials, options?.signal)
    if (options?.signal?.aborted) {
      return abortedClaudeRateLimitResult()
    }
    if (copiedMismatch) {
      return makeClaudeUsageResult(
        'error',
        `System default credentials match ${copiedMismatch.email}. Sign in to System default again.`,
        {
          ...metadata,
          failureKind: 'missing-credentials',
          attemptedSources: []
        }
      )
    }
  }
  const exp = options?.explicit === true
  const sig = options?.signal
  const home = H.resolveClaudeUsageHomeKey(options?.authPreparation)
  const dig = H.hashClaudeUsageToken(token)
  const proxy =
    options?.authPreparation && options.authPreparation.runtime !== 'wsl'
      ? {
          configDir: options.authPreparation.configDir,
          networkProxySettings: options?.networkProxySettings
        }
      : undefined
  const bRes = await A.admitClaudeRead({
    k: home,
    d: dig,
    exp,
    at: options?.requestedAt,
    sig,
    onFreshDenial: options?.onFreshDenial,
    pace: options?.paceBeforeDispatch,
    shouldCancelBeforeSend: options?.shouldCancelBeforeSend,
    run: async (s, h) => {
      const value = await fetchClaudeOAuthUsage(token, s, proxy, h, credentials.planType)
      const ok = value.status === 'ok'
      return s.aborted && !ok ? { kind: 'aborted' } : { kind: 'ok', value, cacheable: ok }
    }
  })
  if (bRes.kind === 'aborted') {
    return abortedClaudeRateLimitResult()
  }
  if (bRes.kind !== 'ok') {
    const error = bRes.error
    emitAdmissionOutcome(options, bRes.outcome, bRes.retryAtMs)
    if (options?.signal?.aborted) {
      return abortedClaudeRateLimitResult()
    }
    const classification = classifyClaudeOAuthUsageError(error)
    // fork-comment-ok: a refused token must not be handed to the probe; the refresh is what fixes the account.
    if (!classification.shouldAttemptCredentialRefresh) {
      // fork-comment-ok: the probe answers only for a refusal a turn can outlast (local(usage)).
      if (PROBE_ANSWERS_FAILURE.has(classification.failureKind)) {
        const probed = await readActiveClaudeUsageFromProbe(
          options,
          undefined,
          probeToken(credentials)
        )
        if (probed) {
          return withEndpointWait(probed, error)
        }
        if (options?.signal?.aborted) {
          return abortedClaudeRateLimitResult()
        }
      }
      // fork-comment-ok: a setup token has no profile scope, so this refusal is permanent (local(usage)).
      if (classification.failureKind === 'missing-scope' && credentials.source === 'settings-env') {
        return makeClaudeUsageResult('unavailable', 'No subscription plan — API key billing', {
          ...metadata,
          failureKind: 'missing-scope',
          attemptedSources: ['oauth']
        })
      }
      return usageErrorResult(error, credentials, metadata, bRes.retryAtMs)
    }
    // Why: a token this poll already spent is not spent again.
    if (refreshedAlready) {
      return signInRequiredResult(metadata)
    }
    const outcome = await refreshStoredClaudeLogin(credentials, token)
    if (options?.signal?.aborted) {
      return abortedClaudeRateLimitResult()
    }
    if (outcome.status !== 'refreshed') {
      return refreshFailureResult(outcome, metadata)
    }
    return readClaudeUsage(outcome.accessToken, credentials, metadata, options, outcome.exchanged)
  }
  const usage = bRes.value
  if (usage.status === 'ok' && options?.signal?.aborted) {
    return abortedClaudeRateLimitResult()
  }
  emitAdmissionOutcome(options, bRes.outcome)
  if (usage.status !== 'ok') {
    return usage
  }
  return {
    ...usage,
    ...(credentials.planType ? { planType: credentials.planType } : {}),
    usageMetadata: { ...usage.usageMetadata, ...metadata }
  }
}

// fork-comment-ok: only a settings-env login has to be injected (local(usage)).
function probeToken(credentials: ClaudeOAuthCredentialReadResult): string | null {
  return credentials.source === 'settings-env' ? credentials.token : null
}

// fork-comment-ok: the refusal's own Retry-After must survive onto the reading it caused (local(usage)).
function withEndpointWait(reading: ProviderRateLimits, error: unknown): ProviderRateLimits {
  const retryAfterMs = error instanceof OAuthUsageError ? error.retryAfterMs : null
  return retryAfterMs
    ? {
        ...reading,
        usageMetadata: { ...reading.usageMetadata, retryAtMs: Date.now() + retryAfterMs }
      }
    : reading
}

function refreshStoredClaudeLogin(
  credentials: ClaudeOAuthCredentialReadResult,
  refusedAccessToken: string | null
): Promise<ClaudeOAuthRefreshOutcome> {
  return credentials.refreshTarget
    ? refreshClaudeOAuthCredentials(credentials.refreshTarget, refusedAccessToken)
    : Promise.resolve({ status: 'no-refresh-token' })
}

/** The stored login cannot renew itself any more: say whose move it is. */
function signInRequiredResult(metadata: UsageRateLimitMetadata): ProviderRateLimits {
  // Why the split: System Default has no account to re-select, so the only cure is Claude itself,
  // which is the calm copy the status bar already renders for it.
  return metadata.authProvenance === 'system'
    ? makeClaudeUsageResult('error', 'Claude usage updates the next time Claude runs.', {
        ...metadata,
        failureKind: 'stale-token',
        attemptedSources: ['oauth']
      })
    : makeClaudeUsageResult('error', SIGN_IN_AGAIN, {
        ...metadata,
        failureKind: 'missing-credentials',
        attemptedSources: ['oauth']
      })
}

/** The refresh did not produce a token: say whose move it is. */
function refreshFailureResult(
  outcome: Exclude<ClaudeOAuthRefreshOutcome, { status: 'refreshed' }>,
  metadata: UsageRateLimitMetadata
): ProviderRateLimits {
  // Why: a refused grant or an absent one is dead — only a fresh sign-in can renew the login.
  if (outcome.status === 'rejected' || outcome.status === 'no-refresh-token') {
    return signInRequiredResult(metadata)
  }
  // Why: a throttle or outage leaves the same login worth retrying on the next poll.
  return makeClaudeUsageResult('error', 'Claude usage is waiting for its sign-in to refresh.', {
    ...metadata,
    failureKind: 'refreshable-credentials-without-token',
    attemptedSources: ['oauth']
  })
}

function usageErrorResult(
  error: unknown,
  credentials: ClaudeOAuthCredentialReadResult,
  metadata: UsageRateLimitMetadata,
  explicitRetryAtMs?: number
): ProviderRateLimits {
  const { failureKind } = classifyClaudeOAuthUsageError(error)
  // fork-comment-ok: read as a lapsed login this branch would answer SIGN_IN_AGAIN; Claude renews
  // the access token itself, and that is why the copy below stays calm.
  if (failureKind === 'stale-token') {
    return canClaudeRenewLogin(credentials, error)
      ? makeClaudeUsageResult('error', 'Claude usage updates the next time Claude runs.', {
          ...metadata,
          failureKind,
          attemptedSources: ['oauth']
        })
      : makeClaudeUsageResult('error', SIGN_IN_AGAIN, {
          ...metadata,
          failureKind: 'missing-credentials',
          attemptedSources: ['oauth']
        })
  }
  // Why: the 429 wait gates the poll, and both messages tell the user why usage is missing.
  const retryAfterMs = error instanceof OAuthUsageError ? error.retryAfterMs : null
  const retryAtMs = explicitRetryAtMs ?? (retryAfterMs ? Date.now() + retryAfterMs : undefined)
  const message =
    (failureKind === 'rate-limited' || failureKind === 'missing-scope') &&
    error instanceof OAuthUsageError
      ? error.message
      : 'Claude usage is unavailable.'
  return makeClaudeUsageResult('error', message, {
    ...metadata,
    failureKind,
    attemptedSources: ['oauth'],
    ...(retryAtMs !== undefined ? { retryAtMs } : {})
  })
}

// Mirrors Claude Code's own refreshability check; anything else needs a new sign-in.
function canClaudeRenewLogin(
  credentials: ClaudeOAuthCredentialReadResult,
  error: unknown
): boolean {
  const refreshTokenExpiresAt = credentials.refreshTokenExpiresAt
  return (
    credentials.hasRefreshableCredentials &&
    (refreshTokenExpiresAt === undefined || refreshTokenExpiresAt > Date.now()) &&
    !(error instanceof OAuthUsageError && /revoked/i.test(error.message))
  )
}

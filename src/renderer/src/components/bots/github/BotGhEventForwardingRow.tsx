// "Use the installed GitHub `gh` tool for GitHub events?" — the switch that wires the local route in
// one click, and the one line that states what it can see: which repos are forwarded here, whether the
// forwarder is streaming, and how many other bots share it. What it does not promise: no replay.
import React, { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { Switch } from '@/components/ui/switch'
import { cn } from '@/lib/class-names'
import { translate } from '@/i18n/i18n'
import { useTranslate } from '@/i18n/use-translate'
import {
  refreshGhForwarding,
  setGhForwarding,
  useGhForwarding,
  type GhForwardingView
} from '@/lib/gh-event-forwarding'
import { BotHowToAsk, HOW_TO_ASK_ESCAPED } from '@/components/bots/connectors/BotHowToAsk'
import { installWindowVisibilityInterval } from '@/lib/window-activity/window-visibility-interval'
import type { Bot } from '../../../../../shared/bot-types'
import type {
  GhForwardRepoState,
  GhForwardHostState
} from '../../../../../shared/rpc-contract/webhooks-params'

/** How often a shown row re-reads the host: a forwarder that dies must not stay "forwarding". */
const REREAD_MS = 10_000

/** One repo's forwarder, in the words its status actually supports. */
function forwarderLine(repo: GhForwardRepoState): string {
  const shared = repo.bots.length - 1
  if (repo.status !== 'running') {
    return translate(
      'bots.github.events.repoNotForwarding',
      'Events for {{repo}} are not being forwarded right now',
      { repo: repo.repo }
    )
  }
  return shared > 0
    ? translate(
        'bots.github.events.forwardingShared',
        'Events for {{repo}} are forwarded on this computer (shared with {{count}} other bots)',
        {
          repo: repo.repo,
          count: shared,
          defaultValue_one:
            'Events for {{repo}} are forwarded on this computer (shared with {{count}} other bot)'
        }
      )
    : translate(
        'bots.github.events.forwarding',
        'Events for {{repo}} are forwarded on this computer',
        { repo: repo.repo }
      )
}

function stateLine(repo: GhForwardRepoState): string | null {
  switch (repo.status) {
    case 'running':
      return null
    case 'starting':
      return translate('bots.github.events.starting', 'Starting the forwarder…')
    case 'restarting':
      return repo.detail
        ? translate('bots.github.events.restartingWhy', 'Restarting: {{why}}', { why: repo.detail })
        : translate('bots.github.events.restarting', 'Restarting…')
    case 'failed':
      // Past the ladder: it keeps trying, but this is no longer "unlucky".
      return repo.detail
        ? translate('bots.github.events.failedWhy', 'Not working, still retrying: {{why}}', {
            why: repo.detail
          })
        : translate('bots.github.events.failedRetrying', 'Not working; it keeps retrying.')
    case 'waiting':
      return translate(
        'bots.github.events.waiting',
        'Waiting for this computer’s webhook listener.'
      )
    case 'stopped':
      return translate('bots.github.events.stopped', 'Stopped; it restarts on the next change.')
  }
}

/** Where the bot's own switch stands, when the host's picture is a whole one. */
function botPicture(
  state: GhForwardHostState,
  botId: string
): { on: boolean; repos: GhForwardRepoState[] } {
  const mine = state.subscriptions.find((subscription) => subscription.botId === botId)?.repos ?? []
  return {
    on: state.subscriptions.some((subscription) => subscription.botId === botId),
    repos: state.repos.filter((repo) =>
      mine.some((entry) => entry.toLowerCase() === repo.repo.toLowerCase())
    )
  }
}

/** What a refused switch says, in the host's own vocabulary. */
function refusal(error: unknown, botName: string): string {
  const reason = error instanceof Error ? error.message : ''
  if (reason.includes('no_repos')) {
    return translate(
      'bots.github.events.noRepos',
      '{{name}} has not worked in a GitHub repository yet, so there is nothing to forward.',
      { name: botName }
    )
  }
  if (reason.includes('gh_webhook_missing')) {
    return translate(
      'bots.github.events.extensionMissing',
      'The gh webhook extension could not be installed on this computer.'
    )
  }
  if (reason.includes('gh_signed_out')) {
    return translate(
      'bots.github.events.ghSignedOut',
      'gh is signed out on this computer. Ask your owner to run <code>gh auth login</code> here.',
      HOW_TO_ASK_ESCAPED
    )
  }
  if (reason.includes('gh_missing')) {
    return translate(
      'bots.github.events.ghMissing',
      'Install the GitHub CLI (<code>gh</code>) on this computer, then run <code>gh auth login</code>.',
      HOW_TO_ASK_ESCAPED
    )
  }
  return translate(
    'bots.github.events.refused',
    'This computer could not start forwarding: {{reason}}',
    { reason }
  )
}

/** The switch, awaited off the component: resolves to the refusal, or null when it took. */
async function switchForwarding(
  hostId: Parameters<typeof setGhForwarding>[0],
  botId: string,
  on: boolean
): Promise<unknown> {
  try {
    await setGhForwarding(hostId, botId, on)
    return null
  } catch (error) {
    return error
  }
}

export function BotGhEventForwardingRow({
  bot,
  framed = 'inset'
}: {
  bot: Bot
  /** `card`: its own bordered card, for a bot whose connector list is empty. */
  framed?: 'inset' | 'card'
}): React.JSX.Element | null {
  const t = useTranslate()
  const view = useGhForwarding(bot.hostId)
  const [busy, setBusy] = useState<'turning-on' | 'saving' | null>(null)
  // `running` is the host's own claim about a child, and a child can die a second later. The interval
  // only runs while the window is visible, so a hidden Orca does not poll this computer for nothing.
  useEffect(
    () =>
      installWindowVisibilityInterval({
        run: () => void refreshGhForwarding(bot.hostId),
        intervalMs: REREAD_MS
      }),
    [bot.hostId]
  )
  if (view.status === 'off') {
    return null
  }
  const ready: Extract<GhForwardingView, { status: 'ready' }> | null =
    view.status === 'ready' ? view : null
  const picture = ready ? botPicture(ready.state, bot.id) : null
  const gate = ready !== null && ready.state.gh === 'signed-in'
  const on = picture?.on === true
  const pending = busy !== null

  const turn = async (next: boolean): Promise<void> => {
    setBusy(next ? 'turning-on' : 'saving')
    // The try/finally lives at module scope: React Compiler skips a component that holds one.
    const failed = await switchForwarding(bot.hostId, bot.id, next)
    setBusy(null)
    if (failed === null) {
      return
    }
    const said = refusal(failed, bot.name)
    // The host's own words, as one line or as the code-styled sentence it was written as.
    toast.error(/<code>/.test(said) ? <BotHowToAsk text={said} /> : said)
  }

  const lines = picture?.repos.flatMap((repo) => {
    const detail = stateLine(repo)
    return detail === null ? [forwarderLine(repo)] : [forwarderLine(repo), detail]
  })

  return (
    <div
      className={cn(
        'flex items-start justify-between gap-3 text-xs leading-5',
        // The row owns its frame, so a host with no local route leaves no empty card or hairline.
        framed === 'inset'
          ? 'mt-1 border-t border-border px-2 pt-2 pb-1'
          : 'rounded-[10px] border border-border bg-card px-2 pt-1.5 pb-1'
      )}
    >
      <div className="min-w-0">
        <label htmlFor="bot-gh-event-forwarding" className="block text-foreground">
          <BotHowToAsk
            text={t(
              'bots.github.events.title',
              'Use the installed GitHub <code>gh</code> tool for GitHub events?',
              HOW_TO_ASK_ESCAPED
            )}
          />
        </label>
        {view.status === 'loading' ? (
          <p className="text-muted-foreground">
            {t('bots.github.events.checking', 'Checking this computer…')}
          </p>
        ) : null}
        {view.status === 'failed' ? (
          <p className="text-muted-foreground">
            {t('bots.github.events.failed', 'This computer could not say what it forwards.')}
          </p>
        ) : null}
        {ready && !gate ? (
          <p className="text-muted-foreground">
            {ready.state.gh === 'missing'
              ? t(
                  'bots.github.events.ghMissingLine',
                  'Install the GitHub CLI (gh) on this computer, then run gh auth login.'
                )
              : t(
                  'bots.github.events.ghSignedOutLine',
                  'gh is signed out on this computer, so this switch cannot be turned on here.'
                )}
          </p>
        ) : null}
        {ready && picture?.on ? (
          <div className="text-muted-foreground">
            {lines && lines.length > 0 ? (
              lines.map((line, index) => <p key={`${index}-${line}`}>{line}</p>)
            ) : (
              <p>
                {t(
                  'bots.github.events.noForwarder',
                  'Forwarding starts on the next change: no repo this bot works in has a forwarder yet.'
                )}
              </p>
            )}
          </div>
        ) : null}
        {ready && picture && !on ? (
          <p className="text-muted-foreground">
            {t(
              'bots.github.events.off',
              'Forwarded GitHub events reach this bot’s webhook rules only while this is on. Once it is, a rule with no filters takes every forwarded event.'
            )}
          </p>
        ) : null}
        {ready && on && picture.repos.length > 0 ? (
          <p className="text-muted-foreground">
            <BotHowToAsk
              text={t(
                'bots.github.events.noReplay',
                'Not replayed: an event that arrives while forwarding is off, starting or down is lost, so keep a scheduled <code>gh</code> check behind it.',
                HOW_TO_ASK_ESCAPED
              )}
            />
          </p>
        ) : null}
        {ready && (ready.state.matched > 0 || ready.state.unmatched > 0) ? (
          <p className="text-muted-foreground">
            {t(
              'bots.github.events.counts',
              'This computer has taken {{matched}} forwarded deliveries; {{unmatched}} matched no rule.',
              { matched: ready.state.matched, unmatched: ready.state.unmatched }
            )}
          </p>
        ) : null}
        {ready && on && ready.state.cloudRules > 0 ? (
          <p className="text-muted-foreground">
            {t(
              'bots.github.events.cloudRules',
              '{{count}} of the webhook rules on this computer run on Orca Cloud, which these events cannot reach.',
              {
                count: ready.state.cloudRules,
                defaultValue_one:
                  '{{count}} of the webhook rules on this computer runs on Orca Cloud, which these events cannot reach.'
              }
            )}
          </p>
        ) : null}
      </div>
      <Switch
        id="bot-gh-event-forwarding"
        size="compact"
        className="mt-0.5 shrink-0"
        checked={on}
        // Turning on needs `gh`; turning off must always work, or a sign-out strands a forwarder.
        disabled={pending || view.status !== 'ready' || (!gate && !on)}
        pending={busy ?? undefined}
        aria-label={t(
          'bots.github.events.switchLabel',
          'Forward this bot’s GitHub events through gh on this computer'
        )}
        onCheckedChange={(next) => void turn(next)}
      />
    </div>
  )
}

// "Use the installed GitHub `gh` tool for GitHub events?" — the switch that wires the local route in
// one click, and the one line that states what it can see: which repos are forwarded here, whether the
// forwarder is running, and how many other bots share it. What it does not promise: no replay.
import React, { useState } from 'react'
import { toast } from 'sonner'
import { Switch } from '@/components/ui/switch'
import { translate } from '@/i18n/i18n'
import { useTranslate } from '@/i18n/use-translate'
import { setGhForwarding, useGhForwarding, type GhForwardingView } from '@/lib/gh-event-forwarding'
import { BotHowToAsk, HOW_TO_ASK_ESCAPED } from '../BotHowToAsk'
import { botErrorMessage } from '../bot-presentation'
import type { Bot } from '../../../../../shared/bot-types'
import type {
  GhForwardRepoState,
  GhForwardHostState
} from '../../../../../shared/rpc-contract/webhooks-params'

/** One repo's forwarder in words the owner can act on. */
function forwarderLine(repo: GhForwardRepoState): string {
  const shared = repo.bots.length - 1
  const place = translate(
    'bots.github.events.repoForwarded',
    'Events for {{repo}} are forwarded on this computer',
    { repo: repo.repo }
  )
  if (shared <= 0) {
    return place
  }
  return translate(
    'bots.github.events.repoShared',
    '{{place}} (shared with {{count}} other bots)',
    {
      place,
      count: shared,
      defaultValue_one: '{{place}} (shared with {{count}} other bot)'
    }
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
    case 'waiting':
      return translate(
        'bots.github.events.waiting',
        'Waiting for this computer’s webhook listener.'
      )
    case 'stopped':
      return translate(
        'bots.github.events.stopped',
        'Not forwarding; it restarts on the next change.'
      )
  }
}

/** Where the bot's own switch stands, when the host's picture is a whole one. */
function botPicture(
  state: GhForwardHostState,
  botId: string
): { on: boolean; repos: GhForwardRepoState[]; mine: string[] } {
  const own = state.subscriptions.find((subscription) => subscription.botId === botId)
  const mine = own?.repos ?? []
  return {
    on: own !== undefined,
    mine,
    repos: state.repos.filter((repo) =>
      mine.some((entry) => entry.toLowerCase() === repo.repo.toLowerCase())
    )
  }
}

export function BotGhEventForwardingRow({ bot }: { bot: Bot }): React.JSX.Element | null {
  const t = useTranslate()
  const view = useGhForwarding(bot.hostId)
  const [busy, setBusy] = useState<'turning-on' | 'saving' | null>(null)
  if (view.status === 'off') {
    return null
  }
  const ready: Extract<GhForwardingView, { status: 'ready' }> | null =
    view.status === 'ready' ? view : null
  const picture = ready ? botPicture(ready.state, bot.id) : null
  const gate = ready !== null && ready.state.gh === 'signed-in'
  const pending = busy !== null

  const turn = async (on: boolean): Promise<void> => {
    setBusy(on ? 'turning-on' : 'saving')
    try {
      await setGhForwarding(bot.hostId, bot.id, on)
    } catch (error) {
      const reason = error instanceof Error ? error.message : ''
      toast.error(
        reason.includes('no_repos')
          ? translate(
              'bots.github.events.noRepos',
              '{{name}} has not worked in a GitHub repository yet, so there is nothing to forward.',
              { name: bot.name }
            )
          : botErrorMessage(error)
      )
    } finally {
      setBusy(null)
    }
  }

  const lines = picture?.repos.flatMap((repo) => {
    const detail = stateLine(repo)
    return detail === null ? [forwarderLine(repo)] : [forwarderLine(repo), detail]
  })

  return (
    <div className="flex items-start justify-between gap-3 text-xs leading-5">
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
            <BotHowToAsk
              text={
                ready.state.gh === 'missing'
                  ? t(
                      'bots.github.events.ghMissing',
                      'Install the GitHub CLI (<code>gh</code>) on this computer, then run <code>gh auth login</code>.',
                      HOW_TO_ASK_ESCAPED
                    )
                  : t(
                      'bots.github.events.ghSignedOut',
                      'gh is signed out on this computer. Ask your owner to run <code>gh auth login</code> here.',
                      HOW_TO_ASK_ESCAPED
                    )
              }
            />
          </p>
        ) : null}
        {ready && gate && picture?.on ? (
          <div className="text-muted-foreground">
            {lines && lines.length > 0 ? (
              lines.map((line) => <p key={line}>{line}</p>)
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
        {ready && gate && picture && !picture.on ? (
          <p className="text-muted-foreground">
            {t(
              'bots.github.events.off',
              'GitHub events arrive here only when an automation’s own filters ask for them.'
            )}
          </p>
        ) : null}
        {ready && gate && picture?.on ? (
          <p className="text-muted-foreground">
            <BotHowToAsk
              text={t(
                'bots.github.events.noReplay',
                'Not replayed: an event that arrives while forwarding is off is lost, so keep a scheduled <code>gh</code> check behind it.',
                HOW_TO_ASK_ESCAPED
              )}
            />
          </p>
        ) : null}
      </div>
      <Switch
        id="bot-gh-event-forwarding"
        size="compact"
        className="mt-0.5 shrink-0"
        checked={picture?.on === true}
        disabled={!gate || pending || view.status !== 'ready'}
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

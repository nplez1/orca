// Bot settings: which GitHub identity this bot's gh and its git act as — its host's App, or its owner's
// own account. Only offered where an App is connected, because otherwise there is nothing to choose.
import { UserRound } from 'lucide-react'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { useGithubApp } from '@/lib/github-app-client'
import { useTranslate } from '@/i18n/use-translate'
import type { Bot, BotGithubIdentity } from '../../../../../shared/bot-types'
import type { BotUpdateParams } from '../../../../../shared/rpc-contract/bots-params'
import { SettingsInsetGroup, SettingsInsetRow } from './BotSettingsRows'

const DEFAULT = 'default'

export function BotGithubIdentityGroup({
  bot,
  update
}: {
  bot: Bot
  update: (updates: BotUpdateParams['updates']) => Promise<Bot | null>
}): React.JSX.Element | null {
  const t = useTranslate()
  const app = useGithubApp(bot.hostId)
  const ready = app.view.status === 'ready' ? app.view.value : null
  const login = ready?.connected ? ready.login : null
  // A host with no App has one answer, so the row would be a choice between the same thing twice — unless
  // a choice is already set or the App could not be read: then this is the only way back, and a launch
  // that fails names it.
  const unreadable = ready?.connected === false && ready.unreadable !== undefined
  if (login === null && bot.githubIdentity == null && app.view.status !== 'failed' && !unreadable) {
    return null
  }
  const chosen = bot.githubIdentity ?? DEFAULT
  const label = (choice: string): string =>
    choice === 'app'
      ? login === null
        ? t('bots.settingsView.githubIdentity.appUnreadable', 'The App (unreadable)')
        : t('bots.settingsView.githubIdentity.app', 'The App ({{login}})', { login })
      : choice === 'owner'
        ? t('bots.settingsView.githubIdentity.owner', 'My own account')
        : t('bots.settingsView.githubIdentity.default', 'Default (the App)')
  return (
    <SettingsInsetGroup title={t('bots.settingsView.githubIdentity.group', 'GitHub identity')}>
      <SettingsInsetRow
        icon={<UserRound />}
        title={t('bots.settingsView.githubIdentity.title', 'GitHub identity')}
        detail={t(
          'bots.settingsView.githubIdentity.description',
          'What its gh and its git act as, together: comments, pull requests, commits and pushes. Choosing your own account writes them as you.'
        )}
        wrapDetail
        end={
          <Select
            value={chosen}
            onValueChange={(next) => {
              const identity: BotGithubIdentity | null =
                next === DEFAULT ? null : next === 'app' ? 'app' : 'owner'
              void update({ githubIdentity: identity })
            }}
          >
            <SelectTrigger
              size="sm"
              aria-label={t('bots.settingsView.githubIdentity.title', 'GitHub identity')}
            >
              <SelectValue>{label(chosen)}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={DEFAULT}>{label(DEFAULT)}</SelectItem>
              <SelectItem value="app">{label('app')}</SelectItem>
              <SelectItem value="owner">{label('owner')}</SelectItem>
            </SelectContent>
          </Select>
        }
      />
    </SettingsInsetGroup>
  )
}

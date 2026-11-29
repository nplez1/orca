// The owner's CLI over a bot's record: pause, resume, rename and erase. What a paused bot does with
// its mail and runs is the host's, so each command says what it will hold rather than implying it.
import {
  AGENT_CHAT_PERMISSION_MODES,
  isAgentChatPermissionMode
} from '../../shared/agent-launch/permissions/agent-chat-permission-mode'
import type { Bot } from '../../shared/bot-types'
import { applyBotAgentSetupEdit, getBotAgentSetupEdit } from '../automations/automation-bot-create'
import { getOptionalStringFlag } from '../arguments/flags'
import type { CommandHandler, HandlerContext } from '../dispatch/dispatch'
import { printResult } from '../output/command-result-output'
import { RuntimeClientError } from '../runtime/connection/types'
import { callBots, findBot } from './bot'

const PAUSE_EFFECT =
  'Its chats hold the mail they get until it is resumed, and its runs are skipped while it is paused.'

/** The folder a bot's soul and memory live in, as `orca bot list` and the bot's own notes name it. */
function botHome(bot: Pick<Bot, 'folder'>): string {
  return `~/.orca/bots/${bot.folder}`
}

type Flags = HandlerContext['flags']

async function namedBot(flags: Flags, client: HandlerContext['client']) {
  const selector = getOptionalStringFlag(flags, 'bot')
  if (!selector) {
    throw new RuntimeClientError(
      'invalid_argument',
      'Name a bot: pass the name `orca bot list` shows.'
    )
  }
  return findBot(client, selector)
}

function requireYes(flags: Flags, message: string): void {
  if (flags.get('yes') !== true) {
    throw new RuntimeClientError('confirmation_required', message)
  }
}

export const BOT_LIFECYCLE_HANDLERS: Record<string, CommandHandler> = {
  'bot pause': async ({ flags, client, json }) => {
    const bot = await namedBot(flags, client)
    const result = await callBots<{ bot: Bot }>(client, 'bots.update', {
      botId: bot.id,
      updates: { paused: true }
    })
    printResult(
      result,
      json,
      (value) =>
        `${bot.paused ? `${value.bot.name} is paused.` : `Paused ${value.bot.name}.`} ${PAUSE_EFFECT}`
    )
  },
  'bot resume': async ({ flags, client, json }) => {
    const bot = await namedBot(flags, client)
    // Sent on every resume, not only a seen pause: one still being saved reads as unpaused here.
    const result = await callBots<{ bot: Bot }>(client, 'bots.update', {
      botId: bot.id,
      updates: { paused: false }
    })
    printResult(result, json, (value) =>
      bot.paused
        ? `Resumed ${value.bot.name}. Its chats took the mail they held, and its runs start again.`
        : `${value.bot.name} was not paused. Its chats took any mail they held.`
    )
  },
  'bot rm': async ({ flags, client, json }) => {
    const bot = await namedBot(flags, client)
    const home = botHome(bot)
    requireYes(
      flags,
      `Deleting ${bot.name} removes the bot, its automations and its links here. Its folder stays at ${home}, with its soul and memory. Re-run with --yes to confirm.`
    )
    const result = await callBots<{ deleted: boolean }>(client, 'bots.delete', {
      botId: bot.id,
      // As Delete bot… in Orca: the folder, its soul and its memory stay on disk.
      deleteFolder: false
    })
    printResult(result, json, () => `Deleted ${bot.name}. Its folder stays at ${home}.`)
  },
  'bot update': async ({ flags, client, json }) => {
    const bot = await namedBot(flags, client)
    const updates: Record<string, unknown> = {}
    const changes: string[] = []

    const name = getOptionalStringFlag(flags, 'name')
    if (name !== undefined) {
      updates.name = name
      changes.push(`name ${name}`)
    }

    const edit = getBotAgentSetupEdit(flags)
    if (edit) {
      if (edit.kind === 'clear') {
        throw new RuntimeClientError(
          'invalid_argument',
          'A bot always runs on an agent; --agent takes one such as claude or codex.'
        )
      }
      const setup = applyBotAgentSetupEdit({ agent: bot.agent, launch: bot.launch }, edit)
      if (!setup) {
        throw new RuntimeClientError('invalid_argument', 'A bot always runs on an agent.')
      }
      updates.agent = setup.agent
      // A launch belongs to its agent, so a new one starts from its own defaults.
      updates.launch = setup.launch ?? null
      if (edit.agent !== undefined) {
        changes.push(`agent ${setup.agent}`)
      }
      if (edit.model !== undefined) {
        changes.push(`model ${edit.model}`)
      }
      if (edit.effort !== undefined) {
        changes.push(`effort ${edit.effort}`)
      }
    }

    const permission = getOptionalStringFlag(flags, 'permission-mode')
    if (permission !== undefined) {
      if (permission !== 'default' && !isAgentChatPermissionMode(permission)) {
        throw new RuntimeClientError(
          'invalid_argument',
          `--permission-mode is one of: ${AGENT_CHAT_PERMISSION_MODES.join(', ')}, or default.`
        )
      }
      updates.permissionMode = permission === 'default' ? null : permission
      changes.push(`permission ${permission === 'default' ? 'the chat default' : permission}`)
    }

    if (changes.length === 0) {
      throw new RuntimeClientError(
        'invalid_argument',
        'Nothing to change: pass --name, --agent, --model, --effort or --permission-mode.'
      )
    }
    const result = await callBots<{ bot: Bot }>(client, 'bots.update', { botId: bot.id, updates })
    printResult(result, json, (value) => `Updated ${value.bot.name}: ${changes.join(', ')}.`)
  }
}

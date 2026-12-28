// The owner's CLI over a bot's record: pause, resume, rename and erase. What a paused bot does with
// its mail and runs is the host's, so each command says what it will hold rather than implying it.
import {
  AGENT_CHAT_PERMISSION_MODES,
  isAgentChatPermissionMode
} from '../../shared/agent-launch/permissions/agent-chat-permission-mode'
import { BOT_GITHUB_IDENTITIES } from '../../shared/bots/core/bot-record-schemas'
import type { Bot } from '../../shared/bot-types'
import type { BotUpdateParams } from '../../shared/rpc-contract/bots-params'
import type { RpcResultByMethod } from '../../shared/rpc-contract/rpc-result-by-method'
import { getBotAgentSetupEdit } from '../automations/automation-bot-create'
import { getOptionalStringFlag, getPresentStringFlag } from '../arguments/flags'
import type { CommandHandler, HandlerContext } from '../dispatch/dispatch'
import { printResult } from '../output/command-result-output'
import { RuntimeClientError } from '../runtime/connection/types'
import { applyBotAgentSetupEdit } from './bot-agent-setup-edit'
import { callBots, findBot } from './bot'

/** A paused bot's chats keep their mail, but an ask it never read is dropped (the host's own write). */
function pauseEffect(name: string, alreadyPaused: boolean): string {
  const opening = alreadyPaused ? `${name} is paused.` : `Paused ${name}.`
  return `${opening} Its chats hold the mail they get until it is resumed, its runs are skipped at the claim, and asks it never read are dropped now. A run or turn already started finishes.`
}

/** Named, not pathed: this fork's bots root is its own data folder, not the official client's. */
function folderLabel(bot: Pick<Bot, 'folder'>): string {
  return `The folder (${bot.folder})`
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

type BotGithubIdentity = (typeof BOT_GITHUB_IDENTITIES)[number]

function isBotGithubIdentity(value: string): value is BotGithubIdentity {
  return BOT_GITHUB_IDENTITIES.some((entry) => entry === value)
}

function requireYes(flags: Flags, message: string): void {
  if (flags.get('yes') !== true) {
    throw new RuntimeClientError('confirmation_required', message)
  }
}

export const BOT_LIFECYCLE_HANDLERS: Record<string, CommandHandler> = {
  'bot pause': async ({ flags, client, json }) => {
    const bot = await namedBot(flags, client)
    const result = await callBots(client, 'bots.update', {
      botId: bot.id,
      updates: { paused: true }
    })
    printResult(result, json, (value) => pauseEffect(value.bot.name, bot.paused))
  },
  'bot resume': async ({ flags, client, json }) => {
    const bot = await namedBot(flags, client)
    // Sent on every resume, not only a seen pause: one still being saved reads as unpaused here.
    const result = await callBots(client, 'bots.update', {
      botId: bot.id,
      updates: { paused: false }
    })
    printResult(result, json, (value) =>
      bot.paused
        ? `Resumed ${value.bot.name}. Its chats took the mail they held, and its runs start again.`
        : `${value.bot.name} is running; any mail it held is being delivered.`
    )
  },
  'bot rm': async ({ flags, client, json }) => {
    const bot = await namedBot(flags, client)
    requireYes(
      flags,
      `Deleting ${bot.name} removes the bot, its automations and its linked accounts here, and takes its home out of Orca's workspace list. ${folderLabel(bot)} stays on disk, with its soul and memory. Re-run with --yes to confirm.`
    )
    // Why: `bots.delete` is missing from RpcResultByMethod, so name its reply shape here.
    const result = await client.call<RpcResultByMethod['bots.delete']>('bots.delete', {
      botId: bot.id,
      // As Delete bot… in Orca: the folder, its soul and its memory stay on disk.
      deleteFolder: false
    })
    printResult(result, json, (value) =>
      value.deleted
        ? `Deleted ${bot.name}. ${folderLabel(bot)} stays on disk, with its soul and memory.`
        : `${bot.name} was not deleted.`
    )
  },
  'bot update': async ({ flags, client, json }) => {
    const bot = await namedBot(flags, client)
    const updates: BotUpdateParams['updates'] = {}
    const changes: string[] = []

    // Empty is refused rather than read as absent, which would drop the rename silently.
    const name = getPresentStringFlag(flags, 'name')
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
      if (edit.agent !== undefined) {
        updates.agent = setup.agent
        changes.push(`agent ${setup.agent}`)
      }
      // The launch is written whole, so it is the listing's read back with this change merged in.
      updates.launch = setup.launch ?? null
      if (edit.model !== undefined) {
        changes.push(`model ${edit.model}`)
      }
      if (edit.effort !== undefined) {
        changes.push(`effort ${edit.effort}`)
      }
    }

    // Empty is refused rather than read as absent, which would drop a change silently.
    const permission = getPresentStringFlag(flags, 'permission-mode')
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

    // Which GitHub identity its gh and its git act as; `default` puts back the host's answer.
    const identity = getPresentStringFlag(flags, 'github-identity')
    if (identity !== undefined) {
      if (identity !== 'default' && !isBotGithubIdentity(identity)) {
        throw new RuntimeClientError(
          'invalid_argument',
          `--github-identity is one of: ${BOT_GITHUB_IDENTITIES.join(', ')}, or default.`
        )
      }
      updates.githubIdentity = identity === 'default' ? null : identity
      changes.push(
        `GitHub identity ${identity === 'default' ? 'the default' : identity === 'app' ? 'the App' : 'your own account'}`
      )
    }

    if (changes.length === 0) {
      throw new RuntimeClientError(
        'invalid_argument',
        'Nothing to change: pass --name, --agent, --model, --effort, --permission-mode or --github-identity.'
      )
    }
    const result = await callBots(client, 'bots.update', { botId: bot.id, updates })
    printResult(result, json, (value) => `Updated ${value.bot.name}: ${changes.join(', ')}.`)
  }
}

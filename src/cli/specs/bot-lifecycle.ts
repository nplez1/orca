import { AGENT_CHAT_PERMISSION_MODES } from '../../shared/agent-launch/permissions/agent-chat-permission-mode'
import { CLI_GLOBAL_FLAGS as GLOBAL_FLAGS } from '../../shared/cli/cli-argument-boundary'
import type { CommandSpec } from '../discovery/command-spec'

const BOT_NOTES = ['A bot lives on the computer that runs the command, in its own folder.']

export const BOT_LIFECYCLE_COMMAND_SPECS: CommandSpec[] = [
  {
    path: ['bot', 'pause'],
    summary: 'Pause a bot: its runs are skipped and its chats hold their mail',
    usage: 'orca bot pause <name> [--json]',
    allowedFlags: [...GLOBAL_FLAGS],
    positionalArgs: ['bot'],
    notes: [
      ...BOT_NOTES,
      "A paused bot's chats hold the mail they get instead of dropping it: `orca bot resume <name>` hands it over. Its runs are skipped at the claim — automations, Look around and Tidy-up start nothing — and asks it never read are dropped at the pause, their askers told.",
      'A run or turn already started finishes: the skip is at the claim, so this stops what would start, not what is running.',
      'Nothing is deleted and its folder stays as it is; `orca bot rm <name>` is the delete.'
    ]
  },
  {
    path: ['bot', 'resume'],
    summary: 'Start a paused bot working again, and hand it the mail its chats held',
    usage: 'orca bot resume <name> [--json]',
    allowedFlags: [...GLOBAL_FLAGS],
    positionalArgs: ['bot'],
    notes: [
      ...BOT_NOTES,
      'Its chats take the mail they held as after any busy period, and its runs start again. Safe on a bot that is already running: it takes any mail it held.',
      'Use it when the owner says a bot can work again; anything else it is waiting on keeps waiting.'
    ]
  },
  {
    path: ['bot', 'update'],
    summary: "Change a bot's name, its agent, model or effort, or what its chats may do",
    usage:
      'orca bot update <name> [--name <name>] [--agent <agent>] [--model <id>] [--effort <level>] [--permission-mode <mode|default>] [--json]',
    allowedFlags: [...GLOBAL_FLAGS, 'name', 'agent', 'model', 'effort', 'permission-mode'],
    positionalArgs: ['bot'],
    notes: [
      ...BOT_NOTES,
      '--agent, --model and --effort are the choices a new chat of it starts on: the same agent keeps its options, and another agent starts from its own defaults. --model and --effort without --agent apply to the agent it runs now.',
      `--permission-mode is ${AGENT_CHAT_PERMISSION_MODES.join(', ')}, or default to follow the chat setting again. Only its owner changes permissions in Orca.`,
      '--name is what Orca shows; its folder keeps the name it was made with. Pass at least one of these flags.'
    ]
  },
  {
    path: ['bot', 'rm'],
    destructive: true,
    summary: 'Delete a bot, keeping its folder, soul and memory',
    usage: 'orca bot rm <name> --yes [--json]',
    allowedFlags: [...GLOBAL_FLAGS, 'yes'],
    booleanFlags: ['yes'],
    positionalArgs: ['bot'],
    notes: [
      ...BOT_NOTES,
      'Requires --yes. Its automations, its linked accounts here and its home in Orca’s workspace list go with it; the folder stays on disk with its soul and memory, as Delete bot… does in Orca.',
      'To keep it and only stop it working, use `orca bot pause <name>`.'
    ],
    examples: ['orca bot rm scout --yes']
  }
]

import { availableChatAppCommands } from '../../shared/connectors/chat-app-registry'

export const CHAT_APP_READ_COMMANDS = availableChatAppCommands().flatMap((app) => [
  [app.command!, 'find'],
  [app.command!, 'read'],
  [app.command!, 'check']
])

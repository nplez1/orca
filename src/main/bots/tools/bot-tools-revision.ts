// Which version of a bot's tools a chat launched with, so a chat whose tools changed starts again at
// its next turn. A revision is an opaque digest; the epoch counts this host's own tool writes and
// finished sign-ins per bot folder (a login outside this Orca shows only through the file).
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import type { BotToolRevision, BotToolServer } from '#shared/bot-tools'
import type { BotToolCredential } from './bot-tool-credentials'
import { botGithubAppIdentityOutdated } from '../bot-gh-app-identity'

const epochs = new Map<string, number>()

const key = (folder: string): string => resolve(folder)

export function botToolsEpoch(folder: string): number {
  return epochs.get(key(folder)) ?? 0
}

/** After a tools write or a sign-in that finished; never for one still pending or failed. */
export function advanceBotToolsEpoch(folder: string): void {
  epochs.set(key(folder), botToolsEpoch(folder) + 1)
}

export function forgetBotToolsEpoch(folder: string): void {
  epochs.delete(key(folder))
}

/** `version` is the tools file's own digest, never the saved values themselves. */
export function botToolsRevision(version: string, epoch: number): string {
  return createHash('sha256').update(`${version}\0${epoch}`).digest('hex')
}

const HOST_RUN = randomUUID()
// Lists reach the CLI's JSON output, where an unkeyed hash would let a weak secret be guessed.
const SETTINGS_KEY = randomBytes(32)

/** One tool's settings and saved headers, never its name: a rename keeps its check. */
export function botToolSettingsRevision(
  { name: _name, ...settings }: BotToolServer,
  saved: BotToolCredential | null
): BotToolRevision {
  const digest = createHmac('sha256', SETTINGS_KEY)
    .update(JSON.stringify([settings, saved]))
    .digest('hex')
  return { hostRun: HOST_RUN, digest }
}

/** What Orca's own GitHub App can do on a workspace, as one launch read it. */
export type BotLaunchedAppIdentity = {
  epoch: number
  installationId: number | null
  expiresAtMs: number | null
  /** Which identity that launch resolved to; absent on launches recorded before the setting existed. */
  identity?: 'app' | 'owner'
}

/** What a launch read, from one snapshot, for the chat's later comparisons. */
export type BotLaunchedTools = {
  folder: string
  revision: string
  epoch: number
  appIdentity: BotLaunchedAppIdentity
}

function botLaunchedToolsOutdated(launched: BotLaunchedTools, revision?: string): boolean {
  return (
    botGithubAppIdentityOutdated(launched.appIdentity) ||
    botToolsEpoch(launched.folder) !== launched.epoch ||
    (revision !== undefined && revision !== launched.revision)
  )
}

export function botLaunchToolsChecks(
  launchedOf: (sessionId: string) => BotLaunchedTools | undefined,
  revisionOf: (folder: string) => Promise<string>
): {
  changed: (sessionId: string) => Promise<boolean>
  outdated: (sessionId: string) => boolean
} {
  return {
    changed: async (sessionId) => {
      const launched = launchedOf(sessionId)
      return (
        launched !== undefined &&
        botLaunchedToolsOutdated(launched, await revisionOf(launched.folder))
      )
    },
    outdated: (sessionId) => {
      const launched = launchedOf(sessionId)
      return launched !== undefined && botLaunchedToolsOutdated(launched)
    }
  }
}

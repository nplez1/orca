// The RPC surface for the iMessage channel, beside the other bot connector methods. Settings › Bots is a
// client of these, so a connection, a number, or who may text a bot is changed here and nowhere else.
//
// Every method that *changes* something is `ownerOnly`. Orca's rule is that an agent's CLI never edits
// who may text a bot, and the permission strings do not enforce it: an unstamped local CLI call reads as
// `owner`, so `'workspace'` and `'accounts-admin'` pass for any agent on the box. Without this gate a
// prompt injection could admit an outside number (`member.add`), burn a slug for good
// (`project.delete`), re-point the account (`connect`) or the bot itself
// (`spectrum.connect`), or tear the channel down (`bot.release`).
import {
  PhotonAddMemberParams,
  PhotonConnectParams,
  PhotonCreateBotParams,
  PhotonDeleteProjectParams,
  PhotonReconcileParams,
  PhotonReleaseBotParams,
  PhotonReleaseMemberParams,
  PhotonSpectrumConnectParams,
  PhotonStatusParams,
  type PhotonChannelStatus
} from '../../../../shared/rpc-contract/bots-photon-params'
import { photonChannel, photonChannelStatus } from '../../../bots/photon/photon-runtime'
import { botShareScopedView } from '../../../bots/team-share/bot-share-scoped-view'
import { PhotonStore } from '../../../bots/photon/photon-store'
import { getAppEnvironment } from '../../../../shared/app-lifecycle/app-environment'
import { defineMethod, InvalidArgumentError } from '../core'
import { ownerOnly } from './bots/access/caller-gates'

/** Either a bot Orca still has, or a channel whose bot is gone but whose record still names a project.
 *  The second case matters: after `bots.delete` a released channel's project deletion is the only thing
 *  left to do, and refusing it would leave the slug and the capacity stranded for good. */
async function requireChannel(
  params: { botId: string },
  context: { runtime: Parameters<typeof photonChannel>[0] },
  which: { releasedOk: boolean }
): Promise<void> {
  const live = context.runtime.bots.list().some((bot) => bot.id === params.botId)
  if (live) {
    return
  }
  const record = await new PhotonStore(getAppEnvironment().getPath('userData')).bot(params.botId)
  if (!record || (!which.releasedOk && record.released)) {
    throw new InvalidArgumentError('That bot is gone.')
  }
}

export const BOT_PHOTON_STATUS_METHOD = defineMethod({
  name: 'bots.photon.status',
  permission: 'workspace',
  share: 'not-shared',
  callers: { phone: 'refused', teammate: { class: 'filtered', hostWindow: 'none' } },
  params: PhotonStatusParams,
  handler: async ({ botId }, context): Promise<PhotonChannelStatus> => {
    context.runtime.bots.assertEnabled()
    const botIds = botId ? [botId] : context.runtime.bots.list().map((bot) => bot.id)
    // The service's own store, not a second one over the same files: a key held for the session lives on
    // that instance, so a fresh store reads it as absent and reports `connected: false` on the default
    // path — the one where `storesKey` is off and the key was never written.
    const status = await photonChannelStatus(photonChannel(context.runtime), botIds)
    return botShareScopedView(context)?.['bots.photon.status']?.(status) ?? status
  }
})

export const BOT_PHOTON_CONNECT_METHOD = defineMethod({
  name: 'bots.photon.connect',
  permission: 'accounts-admin',
  share: 'not-shared',
  callers: { phone: 'refused', teammate: 'accountWide' },
  params: PhotonConnectParams,
  handler: async (input, context) => {
    ownerOnly(context, 'Only the owner can connect a Photon account.')
    return photonChannel(context.runtime).connect(input)
  }
})

/**
 * Connects a bot to a Spectrum project the owner already had. Owner-only, exactly like
 * `bots.photon.connect` and for the same reason: without the gate a prompt-injected agent could point any
 * bot at a project it controls, and every sender there would then be someone the bot answers.
 *
 * The permission string does not enforce it — an unstamped local CLI call reads as `owner` — so the gate
 * below is the check that matters. Re-pointing a bot that is already reading a project is refused by the
 * service, and the app offers this as a plain choice in the bot's own settings, which is what makes an
 * owner-only method reachable at all.
 */
export const BOT_PHOTON_SPECTRUM_CONNECT_METHOD = defineMethod({
  name: 'bots.photon.spectrum.connect',
  permission: 'workspace',
  share: 'not-shared',
  callers: { phone: 'refused', teammate: 'accountWide' },
  params: PhotonSpectrumConnectParams,
  handler: async ({ botId, projectId, projectSecret, storesSecret }, context) => {
    ownerOnly(context, 'Only the owner can connect a bot to a Spectrum project.')
    await requireChannel({ botId }, context, { releasedOk: false })
    return photonChannel(context.runtime).connectSpectrum({
      botId,
      projectId,
      projectSecret,
      storesSecret
    })
  }
})

export const BOT_PHOTON_CREATE_METHOD = defineMethod({
  name: 'bots.photon.create',
  permission: 'workspace',
  share: 'not-shared',
  callers: { phone: 'refused', teammate: 'accountWide' },
  params: PhotonCreateBotParams,
  handler: async ({ botId, handle, accountKey }, context) => {
    ownerOnly(context, 'Only the owner can give a bot an iMessage number.')
    await requireChannel({ botId }, context, { releasedOk: false })
    const bot = context.runtime.bots.list().find((entry) => entry.id === botId)
    const outcome = await photonChannel(context.runtime).createBot({
      botId,
      botName: bot?.name ?? botId,
      handle,
      ...(accountKey ? { accountKey } : {})
    })
    return {
      projectId: outcome.record.projectId,
      slug: outcome.record.slug,
      phoneNumber: outcome.record.phoneNumber ?? null,
      created: outcome.createdProject
    }
  }
})

export const BOT_PHOTON_ADD_MEMBER_METHOD = defineMethod({
  name: 'bots.photon.member.add',
  permission: 'workspace',
  share: 'not-shared',
  callers: { phone: 'refused', teammate: 'accountWide' },
  params: PhotonAddMemberParams,
  handler: async ({ botId, handle }, context) => {
    ownerOnly(context, 'Only your owner changes who may text a bot, in Orca.')
    await requireChannel({ botId }, context, { releasedOk: false })
    return photonChannel(context.runtime).addMember({ botId, handle })
  }
})

export const BOT_PHOTON_RELEASE_MEMBER_METHOD = defineMethod({
  name: 'bots.photon.member.release',
  permission: 'workspace',
  share: 'not-shared',
  callers: { phone: 'refused', teammate: 'accountWide' },
  params: PhotonReleaseMemberParams,
  handler: async ({ botId, handle }, context) => {
    ownerOnly(context, 'Only your owner changes who may text a bot, in Orca.')
    await requireChannel({ botId }, context, { releasedOk: false })
    return photonChannel(context.runtime).releaseMember({ botId, handle })
  }
})

export const BOT_PHOTON_DELETE_METHOD = defineMethod({
  name: 'bots.photon.bot.release',
  permission: 'workspace',
  share: 'not-shared',
  callers: { phone: 'refused', teammate: 'accountWide' },
  params: PhotonReleaseBotParams,
  handler: async ({ botId }, context) => {
    ownerOnly(context, 'Only the owner can release a bot’s iMessage channel.')
    await requireChannel({ botId }, context, { releasedOk: true })
    return photonChannel(context.runtime).releaseBot(botId)
  }
})

export const BOT_PHOTON_DELETE_PROJECT_METHOD = defineMethod({
  name: 'bots.photon.project.delete',
  permission: 'accounts-admin',
  share: 'not-shared',
  callers: { phone: 'refused', teammate: 'accountWide' },
  params: PhotonDeleteProjectParams,
  handler: async ({ botId, confirmSlug }, context) => {
    ownerOnly(context, 'Only the owner can delete a Photon project; its slug can never be reused.')
    await requireChannel({ botId }, context, { releasedOk: true })
    return photonChannel(context.runtime).deleteProject({ botId, confirmSlug })
  }
})

/** Finishes a half-provisioned bot: the reconciler's production caller, and the repair for a bot whose
 *  project key is missing or whose assignment list has drifted from the provider's. */
export const BOT_PHOTON_RECONCILE_METHOD = defineMethod({
  name: 'bots.photon.reconcile',
  permission: 'workspace',
  share: 'not-shared',
  callers: { phone: 'refused', teammate: 'accountWide' },
  params: PhotonReconcileParams,
  handler: async ({ botId }, context) => {
    ownerOnly(context, 'Only the owner can repair a bot’s iMessage channel.')
    await requireChannel({ botId }, context, { releasedOk: false })
    return photonChannel(context.runtime).reconcile(botId)
  }
})

export const BOT_PHOTON_METHODS = [
  BOT_PHOTON_STATUS_METHOD,
  BOT_PHOTON_CONNECT_METHOD,
  BOT_PHOTON_SPECTRUM_CONNECT_METHOD,
  BOT_PHOTON_CREATE_METHOD,
  BOT_PHOTON_ADD_MEMBER_METHOD,
  BOT_PHOTON_RELEASE_MEMBER_METHOD,
  BOT_PHOTON_DELETE_METHOD,
  BOT_PHOTON_DELETE_PROJECT_METHOD,
  BOT_PHOTON_RECONCILE_METHOD
]

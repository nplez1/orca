// An existing Spectrum project's pair proving itself before Orca keeps anything: the project id from the
// owner's dashboard and its project secret. This is the Spectrum Cloud host, not the Beta API that
// `photon-contract.ts` pins — no version header, HTTP Basic instead of a Bearer key — so it has its own
// base and its own schema rather than sharing a contract it does not speak.
//
// The read is the cheapest call that answers "is this pair real": the same one `Spectrum()` makes at
// startup, and the only one that answers with the project's slug, which is all the record needs from it.
import { z } from 'zod'
import type { PhotonSpectrumSecretRejection } from '../../../shared/rpc-contract/bots-photon-params'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'

/** Where a Spectrum project's own settings live, and the host the pair authenticates against. */
export const SPECTRUM_CLOUD_BASE = 'https://spectrum.photon.codes'

/** One deadline for the probe, so a half-open connection cannot hold a connect call for ever. */
const SPECTRUM_PROBE_TIMEOUT_MS = 20_000

const NonEmpty = lazyZodSchema(() => z.string().min(1))

/** Spectrum Cloud wraps every answer in `{ succeed, data }`; a project read carries name and slug, and an
 *  id only when the host chooses to restate it — the live host answers the project the path names without
 *  one, which is why the id being read for is what Orca keeps. */
const SpectrumProjectResponse = lazyZodSchema(() =>
  z
    .object({
      succeed: z.boolean(),
      data: z.object({
        id: NonEmpty.nullish(),
        name: z.string(),
        slug: NonEmpty.nullish()
      })
    })
    .transform((envelope, ctx) => {
      if (!envelope.succeed) {
        ctx.addIssue({ code: 'custom', path: ['succeed'], message: 'The read refused' })
        return z.NEVER
      }
      return {
        restatedProjectId: envelope.data.id ?? null,
        name: envelope.data.name,
        slug: envelope.data.slug ?? null
      }
    })
)

/** The project a proven pair names, as the record keeps it. */
export type PhotonSpectrumProject = {
  projectId: string
  name: string
  slug: string | null
}

/** The project's enabled platforms, which is how a project with no iMessage is caught before it is saved. */
const SpectrumPlatformsResponse = lazyZodSchema(() =>
  z
    .object({
      succeed: z.boolean(),
      data: z.record(z.string(), z.object({ enabled: z.boolean() }))
    })
    .transform((envelope, ctx) => {
      if (!envelope.succeed) {
        ctx.addIssue({ code: 'custom', path: ['succeed'], message: 'The read refused' })
        return z.NEVER
      }
      return envelope.data
    })
)

export type PhotonSpectrumFetch = (input: string, init: RequestInit) => Promise<Response>

/**
 * A pair Spectrum will not accept any more, thrown by the probe: it refuses the secret, or it has no such
 * project. Everything else the probe can fail with — an unreachable host, a 500, a body this build cannot
 * read — is transient, and the difference is what a running channel has to act on rather than log.
 */
export class PhotonSpectrumSecretRejected extends Error {
  constructor(
    readonly rejection: PhotonSpectrumSecretRejection,
    message: string
  ) {
    super(message)
    this.name = 'PhotonSpectrumSecretRejected'
  }
}

/**
 * Whether a failed read was Spectrum refusing the pair, which no retry can repair — or null, which means
 * try again. The caller's own failure cannot answer it: the SDK's stream reconnects for ever instead of
 * surfacing a refusal, and a send fails the same way whether the credential or the connection is at fault.
 */
export function photonSpectrumSecretRejection(
  error: unknown
): PhotonSpectrumSecretRejection | null {
  return error instanceof PhotonSpectrumSecretRejected ? error.rejection : null
}

/** The Basic header the pair is sent as. Never logged, and never part of an error message. */
function basicAuth(projectId: string, projectSecret: string): string {
  return `Basic ${Buffer.from(`${projectId}:${projectSecret}`, 'utf8').toString('base64')}`
}

const UUID_SHAPED = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * The id the host answers for. It matches a UUID without regard to case (confirmed against the live host),
 * and the record compares ids as strings — so two casings of one project would be two projects, and a
 * second bot could be pointed at the same inbox. Anything that is not a UUID is left exactly as pasted.
 */
function canonicalProjectId(projectId: string): string {
  return UUID_SHAPED.test(projectId) ? projectId.toLowerCase() : projectId
}

/** One GET against the Spectrum Cloud root, with the project's pair. Every read here needs it: the paths
 *  answer 401 without, which is how a platforms read once made every project unknown. */
async function spectrumGet(
  input: {
    baseUrl?: string
    fetchImpl?: PhotonSpectrumFetch
  },
  path: string,
  authorization: string
): Promise<Response> {
  const base = (input.baseUrl ?? SPECTRUM_CLOUD_BASE).replace(/\/+$/, '')
  const send = input.fetchImpl ?? ((target, init) => fetch(target, init))
  return send(`${base}${path}`, {
    method: 'GET',
    headers: { authorization, accept: 'application/json' },
    signal: AbortSignal.timeout(SPECTRUM_PROBE_TIMEOUT_MS)
  })
}

/**
 * Whether the project can receive an iMessage at all, which is what this channel reads. `null` is "Orca
 * does not know": the platforms read is not part of proving the pair, so an answer this build cannot
 * read is passed over rather than refusing a project the pair already proved. The pair goes with it —
 * an unauthenticated read of this path answers 401, which would make every project unknown.
 */
async function projectReadsImessage(
  input: { baseUrl?: string; fetchImpl?: PhotonSpectrumFetch },
  projectId: string,
  authorization: string
): Promise<boolean | null> {
  try {
    const response = await spectrumGet(
      input,
      `/projects/${encodeURIComponent(projectId)}/platforms/`,
      authorization
    )
    if (!response.ok) {
      return null
    }
    const parsed = SpectrumPlatformsResponse.safeParse(await response.json())
    return parsed.success ? (parsed.data.imessage?.enabled ?? null) : null
  } catch {
    return null
  }
}

/**
 * Reads the project the pair names, or throws a refusal that says what to do about it. Four answers,
 * because they are four different mistakes: the pair is wrong, the id is not one this endpoint accepts
 * (a Photon 2.0 `pho_prj_…` id pasted into a Stable API field), the project does not exist, or Spectrum
 * would not answer at all. A project with no iMessage platform is a fifth: the pair is real and nothing
 * would ever reach the bot.
 */
export async function probePhotonSpectrumProject(input: {
  projectId: string
  projectSecret: string
  baseUrl?: string
  fetchImpl?: PhotonSpectrumFetch
}): Promise<PhotonSpectrumProject> {
  const projectId = canonicalProjectId(input.projectId)
  const url = `/projects/${encodeURIComponent(projectId)}/`
  const authorization = basicAuth(projectId, input.projectSecret)
  let response: Response
  try {
    response = await spectrumGet(input, url, authorization)
  } catch (error) {
    // The reason only: a thrown fetch error carries the URL, which carries the project id and never the
    // secret, but the pair is what was refused and that is what the owner has to be told about.
    throw new Error(
      `Orca could not reach Spectrum to check project ${projectId}: ${error instanceof Error ? error.message : String(error)}`
    )
  }
  if (response.status === 401 || response.status === 403) {
    throw new PhotonSpectrumSecretRejected(
      'refused',
      `Spectrum refused that project ID and secret. Copy both from the project’s Settings page in the Photon dashboard.`
    )
  }
  if (response.status === 422) {
    // The path is validated before the pair is read, so this is the id's shape and never the secret:
    // a `pho_prj_…` id (Photon 2.0) answers 422 here, where a UUID reaches the 401. Not a secret
    // rejection: pasting the secret again cannot repair an id the endpoint will not route.
    throw new Error(
      `Spectrum does not recognise ${projectId} as a project ID. The one on the project’s Settings page is a UUID, not an id starting with pho_prj_.`
    )
  }
  if (response.status === 404) {
    throw new PhotonSpectrumSecretRejected(
      'gone',
      `Spectrum has no project ${projectId}. Check the id on the project’s Settings page in the Photon dashboard.`
    )
  }
  if (!response.ok) {
    throw new Error(`Spectrum could not read project ${projectId}: it answered ${response.status}.`)
  }
  const body: unknown = await response.json().catch(() => null)
  const parsed = SpectrumProjectResponse.safeParse(body)
  if (!parsed.success) {
    // Issues only: a zod issue names the path and the rule, never the value it refused.
    throw new Error(
      `Spectrum answered project ${projectId} with a shape Orca does not recognise (${parsed.error.issues
        .map((issue) => issue.path.join('.') || 'root')
        .join(', ')}).`
    )
  }
  // Compared through the same shape rule: a host that restates the id in another case names the same
  // project, and refusing that would be a refusal of the id this build just asked for.
  if (
    parsed.data.restatedProjectId !== null &&
    canonicalProjectId(parsed.data.restatedProjectId) !== projectId
  ) {
    throw new Error(
      `Spectrum answered project ${parsed.data.restatedProjectId} for the id that was pasted (${projectId}), so nothing was saved.`
    )
  }
  const project: PhotonSpectrumProject = {
    projectId,
    name: parsed.data.name,
    slug: parsed.data.slug
  }
  if ((await projectReadsImessage(input, project.projectId, authorization)) === false) {
    throw new Error(
      `Spectrum project ${project.projectId} has no iMessage platform enabled, so nothing would ever reach this bot. Turn iMessage on for the project in Spectrum, then connect it again.`
    )
  }
  return project
}

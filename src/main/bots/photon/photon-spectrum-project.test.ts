import { describe, expect, it } from 'vitest'
import {
  photonSpectrumSecretRejection,
  probePhotonSpectrumProject,
  type PhotonSpectrumFetch
} from './photon-spectrum-project'

/** A real project id's shape: the live host refuses anything else in the path before it reads the pair. */
const PROJECT_ID = 'de7f7eb8-d6c3-429f-baa5-d9a3f4c0af9b'
const pair = { projectId: PROJECT_ID, projectSecret: 'pho_sk_project_secret' }
const basicAuth = `Basic ${Buffer.from(`${PROJECT_ID}:${pair.projectSecret}`).toString('base64')}`

/** What Spectrum Cloud answers, keyed by the path that was asked for. */
function spectrumAnswering(byPath: Record<string, Response>): PhotonSpectrumFetch {
  return async (input) => {
    const path = new URL(input).pathname
    return byPath[path] ?? new Response('{}', { status: 404 })
  }
}

const projectRead = (data: Record<string, unknown>): Response =>
  new Response(JSON.stringify({ succeed: true, data }), {
    status: 200,
    headers: { 'content-type': 'application/json' }
  })

const platformsRead = (data: Record<string, { enabled: boolean }>): Response =>
  new Response(JSON.stringify({ succeed: true, data }), {
    status: 200,
    headers: { 'content-type': 'application/json' }
  })

describe('probing a Spectrum project with its own pair', () => {
  it('proves the pair with a Basic-auth project read and keeps its id, name and slug', async () => {
    const seen: { url: string; authorization: string | null }[] = []
    const fetchImpl: PhotonSpectrumFetch = async (input, init) => {
      seen.push({
        url: input,
        authorization: new Headers(init.headers).get('authorization')
      })
      return new URL(input).pathname.endsWith('/platforms/')
        ? platformsRead({ imessage: { enabled: true } })
        : projectRead({ id: PROJECT_ID, name: 'Support', slug: 'support-1a2b' })
    }

    expect(await probePhotonSpectrumProject({ ...pair, fetchImpl })).toEqual({
      projectId: PROJECT_ID,
      name: 'Support',
      slug: 'support-1a2b'
    })
    expect(seen[0]).toEqual({
      url: `https://spectrum.photon.codes/projects/${PROJECT_ID}/`,
      authorization: basicAuth
    })
    // The platforms read carries the pair too: unauthenticated it answers 401, and every project would
    // then read as one Orca knows nothing about.
    expect(seen[1]).toEqual({
      url: `https://spectrum.photon.codes/projects/${PROJECT_ID}/platforms/`,
      authorization: basicAuth
    })
  })

  it('keeps the id it asked for when the answer names the project only by its path', async () => {
    // The live host answers like this: name and slug, no id, so a schema that demands one refuses every
    // real project.
    const fetchImpl = spectrumAnswering({
      [`/projects/${PROJECT_ID}/`]: projectRead({
        name: 'Hermes (Home)',
        slug: 'herme-4iep',
        profile: { imessageSynced: false }
      }),
      [`/projects/${PROJECT_ID}/platforms/`]: platformsRead({ imessage: { enabled: true } })
    })

    expect(await probePhotonSpectrumProject({ ...pair, fetchImpl })).toEqual({
      projectId: PROJECT_ID,
      name: 'Hermes (Home)',
      slug: 'herme-4iep'
    })
  })

  it('lowers the id before asking, because the host matches a UUID without regard to case', async () => {
    // Two casings of one project are two records and two bots on one inbox, so the record keeps one form.
    const asked: string[] = []
    const seen: { authorization: string | null }[] = []
    const fetchImpl: PhotonSpectrumFetch = async (input, init) => {
      const path = new URL(input).pathname
      asked.push(path)
      seen.push({ authorization: new Headers(init.headers).get('authorization') })
      return path.endsWith('/platforms/')
        ? platformsRead({ imessage: { enabled: true } })
        : projectRead({ name: 'Support', slug: 'support-1a2b' })
    }

    const project = await probePhotonSpectrumProject({
      ...pair,
      projectId: PROJECT_ID.toUpperCase(),
      fetchImpl
    })

    expect(project.projectId).toBe(PROJECT_ID)
    expect(asked).toEqual([`/projects/${PROJECT_ID}/`, `/projects/${PROJECT_ID}/platforms/`])
    expect(seen[0]?.authorization).toBe(basicAuth)
  })

  it('accepts an explicit null id and slug, which is neither the live shape nor a refusal', async () => {
    const fetchImpl = spectrumAnswering({
      [`/projects/${PROJECT_ID}/`]: projectRead({ id: null, name: 'Support', slug: null }),
      [`/projects/${PROJECT_ID}/platforms/`]: platformsRead({ imessage: { enabled: true } })
    })

    expect(await probePhotonSpectrumProject({ ...pair, fetchImpl })).toEqual({
      projectId: PROJECT_ID,
      name: 'Support',
      slug: null
    })
  })

  it('refuses a pair Spectrum will not accept, saying where both halves are read', async () => {
    const fetchImpl = spectrumAnswering({
      [`/projects/${PROJECT_ID}/`]: new Response('{}', { status: 401 })
    })

    await expect(probePhotonSpectrumProject({ ...pair, fetchImpl })).rejects.toThrow(
      /refused that project ID and secret/
    )
  })

  it('names the id a Photon 2.0 project id is not, when the path refuses its shape', async () => {
    const fetchImpl = spectrumAnswering({
      [`/projects/${PROJECT_ID}/`]: new Response('{"code":"VALIDATION_ERROR"}', { status: 422 })
    })

    await expect(probePhotonSpectrumProject({ ...pair, fetchImpl })).rejects.toThrow(
      /is a UUID, not an id starting with pho_prj_/
    )
  })

  it('refuses a project id Spectrum does not have, rather than reading it as empty', async () => {
    const fetchImpl = spectrumAnswering({
      [`/projects/${PROJECT_ID}/`]: new Response('{}', { status: 404 })
    })

    await expect(probePhotonSpectrumProject({ ...pair, fetchImpl })).rejects.toThrow(
      new RegExp(`has no project ${PROJECT_ID}`)
    )
  })

  it('refuses a project with no iMessage platform: the pair is real and nothing would reach the bot', async () => {
    const fetchImpl = spectrumAnswering({
      [`/projects/${PROJECT_ID}/`]: projectRead({
        id: PROJECT_ID,
        name: 'Support',
        slug: 'support-1a2b'
      }),
      [`/projects/${PROJECT_ID}/platforms/`]: platformsRead({ imessage: { enabled: false } })
    })

    await expect(probePhotonSpectrumProject({ ...pair, fetchImpl })).rejects.toThrow(
      /no iMessage platform enabled/
    )
  })

  it('connects anyway when the platforms answer is one this build does not read', async () => {
    // Proving the pair is the project read; a shape Orca does not know must not turn that into a refusal.
    const fetchImpl = spectrumAnswering({
      [`/projects/${PROJECT_ID}/`]: projectRead({
        id: PROJECT_ID,
        name: 'Support',
        slug: 'support-1a2b'
      })
    })

    expect((await probePhotonSpectrumProject({ ...pair, fetchImpl })).slug).toBe('support-1a2b')
  })

  it('connects anyway when the platforms read is refused, which says nothing about the pair', async () => {
    const fetchImpl = spectrumAnswering({
      [`/projects/${PROJECT_ID}/`]: projectRead({ name: 'Support', slug: 'support-1a2b' }),
      [`/projects/${PROJECT_ID}/platforms/`]: new Response('{}', { status: 401 })
    })

    expect((await probePhotonSpectrumProject({ ...pair, fetchImpl })).slug).toBe('support-1a2b')
  })

  it('refuses a project read whose id is not the one that was pasted', async () => {
    const fetchImpl = spectrumAnswering({
      [`/projects/${PROJECT_ID}/`]: projectRead({
        id: '0b1c2d3e-4f5a-4b6c-8d7e-9f0a1b2c3d4e',
        name: 'Other',
        slug: 'other-9z8y'
      })
    })

    await expect(probePhotonSpectrumProject({ ...pair, fetchImpl })).rejects.toThrow(
      /answered project 0b1c2d3e-4f5a-4b6c-8d7e-9f0a1b2c3d4e/
    )
  })
})

/** The probe's answer, as a running channel reads it: which refusal, or none at all. */
async function rejectionOf(fetchImpl: PhotonSpectrumFetch): Promise<string | null> {
  try {
    await probePhotonSpectrumProject({ ...pair, fetchImpl })
    return null
  } catch (error) {
    return photonSpectrumSecretRejection(error)
  }
}

describe('telling a refused pair from a failure worth retrying', () => {
  it('names a rejected secret, which no retry can repair', async () => {
    expect(
      await rejectionOf(
        spectrumAnswering({ [`/projects/${PROJECT_ID}/`]: new Response('', { status: 401 }) })
      )
    ).toBe('refused')
    expect(
      await rejectionOf(
        spectrumAnswering({ [`/projects/${PROJECT_ID}/`]: new Response('', { status: 403 }) })
      )
    ).toBe('refused')
  })

  it('names a project Spectrum no longer has, which is a different repair', async () => {
    expect(
      await rejectionOf(
        spectrumAnswering({ [`/projects/${PROJECT_ID}/`]: new Response('', { status: 404 }) })
      )
    ).toBe('gone')
  })

  it('names nothing for a server or network failure, which the channel retries', async () => {
    expect(
      await rejectionOf(
        spectrumAnswering({ [`/projects/${PROJECT_ID}/`]: new Response('', { status: 500 }) })
      )
    ).toBeNull()
    expect(
      await rejectionOf(async () => {
        throw new Error('getaddrinfo ENOTFOUND spectrum.photon.codes')
      })
    ).toBeNull()
  })

  it('names nothing for an answer it cannot read, which is this build’s limit and not a refusal', async () => {
    expect(
      await rejectionOf(
        spectrumAnswering({
          [`/projects/${PROJECT_ID}/`]: new Response('{"nonsense":true}', {
            status: 200,
            headers: { 'content-type': 'application/json' }
          })
        })
      )
    ).toBeNull()
  })
})

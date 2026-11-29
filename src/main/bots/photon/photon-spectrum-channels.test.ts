// The registry that owns one long-lived SDK client per bot: the two things it must not get wrong — a
// position that repeats after a restart, and a client nothing can reach — plus the tick that replaces a
// channel whose stream ended.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PhotonInboundMessage } from './photon-contract'
import { PhotonCursorStore } from './photon-cursor'
import { inboundHarness } from './photon-inbound.test-harness'
import { PhotonInbox } from './photon-inbox'
import type { SpectrumApp, SpectrumMessage, SpectrumSpace } from './photon-spectrum-channel'
import { PhotonSpectrumChannels, type PhotonSpectrumChannelsDeps } from './photon-spectrum-channels'
import { PhotonSpectrumSecretRejected } from './photon-spectrum-project'
import { PhotonSpectrumSecrets } from './photon-spectrum-secrets'
import { PhotonStore } from './photon-store'

let userDataPath: string
beforeEach(() => {
  userDataPath = mkdtempSync(join(tmpdir(), 'orca-photon-channels-'))
})
afterEach(() => {
  rmSync(userDataPath, { recursive: true, force: true })
})

const space: SpectrumSpace = { id: 'space_1' }

const message = (id: string, over: Partial<PhotonInboundMessage> = {}): PhotonInboundMessage => ({
  id,
  conversationId: space.id,
  sender: { handle: '+15551230000' },
  text: 'is the build green?',
  createdAt: 1,
  ...over
})

const sdkMessage = (id: string): SpectrumMessage => ({
  id,
  direction: 'inbound',
  sender: { id: '+15551230000' },
  content: { type: 'text', text: 'is the build green?' },
  timestamp: new Date(1_700_000_000_000)
})

/** A client whose stream yields what it is given and then waits for `stop`, so it stays live. */
function holdingApp(messages: SpectrumMessage[]) {
  let finish: () => void = () => {}
  const finished = new Promise<void>((resolve) => {
    finish = resolve
  })
  const app: SpectrumApp = {
    messages: {
      async *[Symbol.asyncIterator](): AsyncIterableIterator<[SpectrumSpace, SpectrumMessage]> {
        for (const entry of messages) {
          yield [space, entry]
        }
        await finished
      }
    },
    send: async () => undefined,
    stop: async () => {
      finish()
    }
  }
  return app
}

/** A stream that is already over: a channel whose SDK connection ended and nothing is reading. */
function ended(): AsyncIterable<[SpectrumSpace, SpectrumMessage]> {
  return {
    [Symbol.asyncIterator]: () => ({
      next: () => Promise.resolve({ done: true, value: undefined })
    })
  }
}

/** A client whose stream ends on its own, which is the state the tick exists to replace. */
function endingApp(): SpectrumApp {
  return {
    messages: ended(),
    send: async () => undefined,
    stop: async () => undefined
  }
}

function harness(
  createApp: (input: { projectId: string; projectSecret: string }) => Promise<SpectrumApp>,
  probeSecret: PhotonSpectrumChannelsDeps['probeSecret'] = async () => ({
    projectId: 'pho_prj_1',
    name: 'My project',
    slug: 'my-project'
  }),
  now?: () => number
) {
  const store = new PhotonStore(userDataPath)
  const secrets = new PhotonSpectrumSecrets(userDataPath)
  const inbox = new PhotonInbox(store)
  const cursors = new PhotonCursorStore(store)
  const delivered: { id: string; seq: number }[] = []
  const channels = new PhotonSpectrumChannels({
    store,
    cursors,
    secrets,
    inbox,
    inbound: {
      handle: async (input) => {
        delivered.push({ id: input.message.id, seq: input.seq })
        return { kind: 'ran', messageId: input.message.id, chatId: 'chat_1', continued: false }
      },
      recover: async () => []
    },
    sendPath: { retryPending: async () => [] },
    createApp,
    probeSecret,
    ...(now ? { now } : {}),
    log: () => {}
  })
  return { store, secrets, inbox, cursors, channels, delivered }
}

/** A bot on an existing project, with the secret it reads with already kept. */
async function botOnProject(
  test: ReturnType<typeof harness>,
  projectId = 'pho_prj_1'
): Promise<void> {
  await test.store.putBot({ mode: 'spectrum', botId: 'b1', projectId })
  await test.secrets.put('b1', { projectId, secret: 'pho_sk_project_secret' })
}

describe('the Spectrum channel registry', () => {
  it('numbers after both the cursor and the highest position its inbox already holds', async () => {
    const test = harness(async () => holdingApp([sdkMessage('msg_new')]))
    await botOnProject(test)
    await test.inbox.claim('pho_prj_1', message('msg_old'), 3)
    await test.cursors.advance('pho_prj_1', 3, {
      inboxHas: async () => true,
      messageId: 'msg_old',
      unhandledAtOrBelow: async () => null
    })
    // Written but never dealt with, so the cursor never moved past it: a restart that seeded from the
    // cursor alone would hand this position out twice.
    await test.inbox.claim('pho_prj_1', message('msg_later'), 7)

    const channel = await test.channels.start('b1')

    expect(channel).not.toBeNull()
    await vi.waitFor(() => expect(test.delivered).toEqual([{ id: 'msg_new', seq: 8 }]))
  })

  it('closes a client that finished opening while a release ran, instead of publishing it', async () => {
    let openClient: (app: SpectrumApp) => void = () => {}
    const stopped: string[] = []
    const test = harness(
      () =>
        new Promise<SpectrumApp>((resolve) => {
          openClient = (app) => resolve(app)
        })
    )
    await botOnProject(test)

    const starting = test.channels.start('b1')
    // The release lands while the SDK is still opening: the record and the secret are gone by the time it
    // answers, and a channel kept now would be a socket nothing can stop.
    await test.store.forgetBot('b1')
    await test.secrets.forget('b1')
    openClient({
      messages: ended(),
      send: async () => undefined,
      stop: async () => {
        stopped.push('b1')
      }
    })

    expect(await starting).toBeNull()
    expect(stopped).toEqual(['b1'])
    expect(test.channels.running('b1')).toBe(false)
  })

  it('hands the send path no transport once the channel’s stream has ended', async () => {
    const test = harness(async () => endingApp())
    await botOnProject(test)

    await test.channels.start('b1')

    await vi.waitFor(() => expect(test.channels.running('b1')).toBe(false))
    expect(test.channels.transportFor('b1')).toBeNull()
  })

  it('replaces a channel whose stream ended on its own, which is what the health tick promises', async () => {
    const opened: SpectrumApp[] = []
    const test = harness(async () => {
      const app = opened.length === 0 ? endingApp() : holdingApp([])
      opened.push(app)
      return app
    })
    await botOnProject(test)
    await test.channels.start('b1')
    await vi.waitFor(() => expect(test.channels.running('b1')).toBe(false))

    await test.channels.tick()

    expect(opened).toHaveLength(2)
    expect(test.channels.running('b1')).toBe(true)
    test.channels.stop('b1')
  })

  it('replays a message nothing dealt with, which the SDK will never redeliver', async () => {
    // The channel's own catch leaves a refused dispatch unhandled and says "the recovery replays it". For
    // this mode nothing else did: the startup replay and a resume are the only callers, so one transient
    // refusal held the cursor for the rest of the session and the person went unanswered.
    const inboundSide = inboundHarness(userDataPath)
    const secrets = new PhotonSpectrumSecrets(userDataPath)
    const channels = new PhotonSpectrumChannels({
      store: inboundSide.store,
      cursors: inboundSide.cursors,
      secrets,
      inbound: inboundSide.inbound,
      inbox: inboundSide.inbox,
      sendPath: { retryPending: async () => [] },
      createApp: async () => holdingApp([]),
      log: () => {}
    })
    await inboundSide.store.putBot({ mode: 'spectrum', botId: 'b1', projectId: 'pho_prj_1' })
    await secrets.put('b1', { projectId: 'pho_prj_1', secret: 'pho_sk_project_secret' })
    // Written down and never dispatched: what a crash or a refused turn leaves behind.
    await inboundSide.inbox.claim('pho_prj_1', message('msg_held'), 4)
    const channel = await channels.start('b1')

    await channels.tick()

    expect(inboundSide.calls.map((call) => call.text)).toEqual(['is the build green?'])
    expect(await inboundSide.inbox.unhandled('pho_prj_1')).toEqual([])
    expect(await inboundSide.cursors.read('pho_prj_1')).toBe(4)
    channel?.stop()
  })

  it('skips a bot whose record names no project, and one that was released', async () => {
    const opened: SpectrumApp[] = []
    const test = harness(async () => {
      opened.push(endingApp())
      return endingApp()
    })
    await test.store.putBot({ mode: 'account', botId: 'b_account', projectId: 'prj_1' })
    await test.store.putBot({ mode: 'spectrum', botId: 'b_released', projectId: 'pho_prj_2' })
    await test.store.updateBot('b_released', (record) => ({ ...record, released: true }))

    await test.channels.startAll()

    expect(opened).toEqual([])
  })

  it('closes a channel whose stream ended while this start was still opening its own', async () => {
    let opened = 0
    let openFirst: (app: SpectrumApp) => void = () => {}
    const racedStops: string[] = []
    const test = harness(() => {
      opened += 1
      if (opened === 1) {
        return new Promise<SpectrumApp>((resolve) => {
          openFirst = resolve
        })
      }
      return Promise.resolve({
        messages: ended(),
        send: async () => undefined,
        stop: async () => {
          racedStops.push('raced')
        }
      })
    })
    await botOnProject(test)

    const first = test.channels.start('b1')
    // A second start publishes a channel whose stream ends at once, so the entry the first one finds on
    // its way back is one nothing is reading — and replacing it without closing it loses its client.
    await test.channels.start('b1')
    await vi.waitFor(() => expect(test.channels.running('b1')).toBe(false))

    openFirst(holdingApp([]))
    expect(await first).not.toBeNull()

    expect(racedStops).toEqual(['raced'])
    expect(test.channels.running('b1')).toBe(true)
    test.channels.stop('b1')
  })
})

/** The probe's own refusals, in the shape a running channel meets them. */
const refusedPair = new PhotonSpectrumSecretRejected(
  'refused',
  'Spectrum refused that project id and project secret.'
)
const goneProject = new PhotonSpectrumSecretRejected('gone', 'Spectrum has no project pho_prj_1.')

/** A client whose stream is live until it is stopped, but whose send Spectrum refuses. */
function refusingSendApp(): SpectrumApp {
  return {
    // One message so the channel knows a space to reply in: a send to a conversation it never streamed is
    // refused locally, which is a different failure from this one.
    ...holdingApp([sdkMessage('msg_1')]),
    send: async () => {
      throw new Error('Spectrum answered 401 Unauthorized')
    }
  }
}

/** A client whose stream dies with an error, which is a credential revoked while it was being read. */
function failingApp(): SpectrumApp {
  return {
    messages: {
      [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(new Error('401 Unauthorized')) })
    },
    send: async () => undefined,
    stop: async () => undefined
  }
}

describe('a Spectrum project secret Spectrum will not accept', () => {
  it('records the refusal a stream start met, and stops presenting it again every tick', async () => {
    let opened = 0
    const test = harness(
      () => {
        opened += 1
        return Promise.reject(new Error('Spectrum() would not open the project'))
      },
      async () => {
        throw refusedPair
      }
    )
    await botOnProject(test)

    expect(await test.channels.start('b1')).toBeNull()
    expect(test.channels.secretRejected('b1')).toBe('refused')

    // The state's whole point: a restart would present the same rejected credential, so it is not made.
    await test.channels.tick()
    expect(opened).toBe(1)
    expect(test.channels.secretRejected('b1')).toBe('refused')
  })

  it('records a project Spectrum no longer has as its own state, not as a rejected secret', async () => {
    const test = harness(
      () => Promise.reject(new Error('Spectrum() would not open the project')),
      async () => {
        throw goneProject
      }
    )
    await botOnProject(test)

    await test.channels.start('b1')

    expect(test.channels.secretRejected('b1')).toBe('gone')
  })

  it('records nothing for a transient failure, and keeps retrying it', async () => {
    let opened = 0
    let reachable = false
    const test = harness(
      async () => {
        opened += 1
        if (!reachable) {
          throw new Error('getaddrinfo ENOTFOUND spectrum.photon.codes')
        }
        return holdingApp([])
      },
      // A probe that is itself unreachable: the answer to "was this the credential" is no, and no is not a
      // refusal. Returning 'refused' from the probe's catch is what this pins.
      async () => {
        throw new Error('getaddrinfo ENOTFOUND spectrum.photon.codes')
      }
    )
    await botOnProject(test)

    expect(await test.channels.start('b1')).toBeNull()
    expect(test.channels.secretRejected('b1')).toBeNull()

    reachable = true
    await test.channels.tick()

    expect(opened).toBe(2)
    expect(test.channels.running('b1')).toBe(true)
    test.channels.stop('b1')
  })

  it('records a refusal met mid-stream, so the next tick does not restart into it', async () => {
    let opened = 0
    const test = harness(
      async () => {
        opened += 1
        return failingApp()
      },
      async () => {
        throw refusedPair
      }
    )
    await botOnProject(test)

    await test.channels.start('b1')

    await vi.waitFor(() => expect(test.channels.secretRejected('b1')).toBe('refused'))
    await test.channels.tick()
    expect(opened).toBe(1)
  })

  it('records a refusal a send met, and closes the channel that could not send', async () => {
    const test = harness(
      async () => refusingSendApp(),
      async () => {
        throw refusedPair
      }
    )
    await botOnProject(test)
    await test.channels.start('b1')
    await vi.waitFor(() => expect(test.delivered).toHaveLength(1))
    const transport = test.channels.transportFor('b1')

    await expect(transport?.send('space_1', 'the build is green')).rejects.toThrow(/401/)

    expect(test.channels.secretRejected('b1')).toBe('refused')
    expect(test.channels.transportFor('b1')).toBeNull()
  })

  it('leaves a reading channel alone when a refused send turns out not to be the credential', async () => {
    let clock = 1_000_000
    const asked: string[] = []
    const refusedSends: SpectrumApp = {
      ...holdingApp([sdkMessage('msg_1')]),
      send: async () => {
        throw new Error('Orca has no live Spectrum space for this conversation')
      }
    }
    const test = harness(
      async () => refusedSends,
      async ({ projectSecret }) => {
        asked.push(projectSecret)
        return { projectId: 'pho_prj_1', name: 'My project', slug: 'my-project' }
      },
      () => clock
    )
    await botOnProject(test)
    await test.channels.start('b1')
    await vi.waitFor(() => expect(test.delivered).toHaveLength(1))

    await expect(
      test.channels.transportFor('b1')?.send('space_1', 'the build is green')
    ).rejects.toThrow(/no live Spectrum space/)

    expect(asked).toHaveLength(1)
    expect(test.channels.secretRejected('b1')).toBeNull()
    expect(test.channels.running('b1')).toBe(true)

    // An answer that cannot be placed recurs every tick, and each one is not a new question to Spectrum.
    await expect(
      test.channels.transportFor('b1')?.send('space_1', 'the build is green')
    ).rejects.toThrow(/no live Spectrum space/)
    expect(asked).toHaveLength(1)

    clock += 2 * 60_000
    await expect(
      test.channels.transportFor('b1')?.send('space_1', 'the build is green')
    ).rejects.toThrow(/no live Spectrum space/)
    expect(asked).toHaveLength(2)
    test.channels.stop('b1')
  })

  it('asks Spectrum once when two failures want the same answer at the same moment', async () => {
    let asked = 0
    let answer: () => void = () => {}
    const test = harness(
      () => Promise.reject(new Error('Spectrum() would not open the project')),
      async ({ projectId }) => {
        asked += 1
        await new Promise<void>((resolve) => {
          answer = resolve
        })
        return { projectId, name: 'My project', slug: 'my-project' }
      }
    )
    await botOnProject(test)

    const first = test.channels.start('b1')
    const second = test.channels.start('b1')
    await vi.waitFor(() => expect(asked).toBe(1))
    answer()
    await Promise.all([first, second])

    expect(asked).toBe(1)
  })

  it('confirms a channel that is still reading on a slow clock, because the SDK never ends it', async () => {
    // `resumableOrderedStream` reconnects for ever: a credential rotated under a bot that already reads
    // produces no failure to catch, so a bot that looks live is exactly how the silent channel happens.
    let clock = 1_000_000
    let accepting = true
    const asked: string[] = []
    const test = harness(
      async () => holdingApp([]),
      async ({ projectSecret }) => {
        asked.push(projectSecret)
        if (!accepting) {
          throw refusedPair
        }
        return { projectId: 'pho_prj_1', name: 'My project', slug: 'my-project' }
      },
      () => clock
    )
    await botOnProject(test)
    await test.channels.start('b1')

    // The pair it opened with was read at startup, so the clock starts there rather than on the next tick.
    await test.channels.tick()
    expect(asked).toEqual([])

    accepting = false
    clock += 5 * 60_000
    await test.channels.tick()

    expect(asked).toHaveLength(1)
    expect(test.channels.secretRejected('b1')).toBe('refused')
    expect(test.channels.running('b1')).toBe(false)
  })

  it('does not record a refusal that lands after the bot reads a different secret', async () => {
    let answerProbe: () => void = () => {}
    let probed: () => void = () => {}
    const probeAsked = new Promise<void>((resolve) => {
      probed = resolve
    })
    const test = harness(
      () => Promise.reject(new Error('Spectrum() would not open the project')),
      async ({ projectId, projectSecret }) => {
        probed()
        await new Promise<void>((_resolve, reject) => {
          answerProbe = () => reject(refusedPair)
        })
        return { projectId, projectSecret, name: 'My project', slug: 'my-project' }
      }
    )
    await botOnProject(test)

    // The start fails and asks the probe, which is still in flight when the owner pastes a new secret.
    const starting = test.channels.start('b1')
    await probeAsked
    await test.secrets.put('b1', { projectId: 'pho_prj_1', secret: 'pho_sk_rotated_in' })
    answerProbe()
    await starting

    // Nothing closed the channel and no new intent was taken, so only re-reading the pair can tell that this
    // refusal is about a secret nobody reads any more — recording it would park a good pair.
    expect(test.channels.secretRejected('b1')).toBeNull()
  })

  it('asks Spectrum nothing when the bot has no secret to ask about', async () => {
    const asked: string[] = []
    const test = harness(
      () => Promise.reject(new Error('Spectrum() would not open the project')),
      async ({ projectId }) => {
        asked.push(projectId)
        return { projectId, name: 'My project', slug: 'my-project' }
      }
    )
    // No secret on this computer at all, which is `secretMissing`'s state and not a credential to refuse.
    await test.store.putBot({ mode: 'spectrum', botId: 'b1', projectId: 'pho_prj_1' })

    await test.channels.start('b1')

    expect(asked).toEqual([])
    expect(test.channels.secretRejected('b1')).toBeNull()
  })

  it('forgets the refusal when a new pair is tried, which is what connecting again does', async () => {
    let accepted = false
    const test = harness(
      async () => {
        if (!accepted) {
          throw new Error('Spectrum() would not open the project')
        }
        return holdingApp([])
      },
      async () => {
        if (!accepted) {
          throw refusedPair
        }
        return { projectId: 'pho_prj_1', name: 'My project', slug: 'my-project' }
      }
    )
    await botOnProject(test)
    await test.channels.start('b1')
    expect(test.channels.secretRejected('b1')).toBe('refused')

    // A connect closes the old channel before it opens the new one, and the state describes the credential
    // nobody holds any more.
    accepted = true
    test.channels.stop('b1')
    expect(test.channels.secretRejected('b1')).toBeNull()

    expect(await test.channels.start('b1')).not.toBeNull()
    expect(test.channels.secretRejected('b1')).toBeNull()
    test.channels.stop('b1')
  })
})

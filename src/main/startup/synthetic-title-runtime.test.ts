// The synthetic permission label carries no `π` marker, so overwriting pi's own state title
// switches off the ask-card lane's gate for the rest of the card's life (#226).

import { beforeEach, describe, expect, it, vi } from 'vitest'

type EnrichedListener = (event: Parameters<typeof driveSyntheticTitleFromHookStatus>[0]) => void

const hooks = vi.hoisted(() => {
  const enriched: EnrichedListener[] = []
  return { enriched, ingest: vi.fn() }
})
const titles = vi.hoisted(() => new Map<string, string>())

vi.mock('../pty/pane/key-state', () => ({
  registerPaneKeyTeardownListener: vi.fn(),
  getPtyIdForPaneKey: (paneKey: string) => (paneKey === 'pane-1' ? 'pty-1' : null)
}))
vi.mock('../agent-hooks/server/agent-hook-server', () => ({
  agentHookServer: {
    subscribePaneStatusClear: vi.fn(),
    subscribeStatusDrop: vi.fn(),
    subscribeEnrichedStatus: (listener: EnrichedListener) => {
      hooks.enriched.push(listener)
      return () => {}
    }
  }
}))

import { driveSyntheticTitleFromHookStatus } from './main-window/synthetic-title-runtime'
import { mainProcessState } from './main-process-state'

function status(
  state: 'working' | 'done' | 'waiting',
  agentType: string
): Parameters<EnrichedListener>[0] {
  return { paneKey: 'pane-1', payload: { state, agentType } }
}

beforeEach(() => {
  hooks.enriched.length = 0
  hooks.ingest.mockReset()
  titles.clear()
  mainProcessState.store = null
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: driveSyntheticTitle only reads these two runtime members.
  mainProcessState.core.runtime = {
    parts: {
      ingestion: { ingestSyntheticTitleFrame: hooks.ingest },
      output: {
        getTrackedPtyTitle: (ptyId: string) => titles.get(ptyId) ?? null,
        getTrackedVisiblePtyTitle: (ptyId: string) => titles.get(ptyId) ?? null
      }
    }
  } as unknown as typeof mainProcessState.core.runtime
})

// Why both brands: the renderer rebrands a pi title to its owner label (`Pi ! …`), and a pi build
// can paint that form itself, so the glyph is not what may decide this.
const PI_PERMISSION_TITLES = ['π ! main', 'Pi ! main'] as const
const PI_IDLE_TITLES = ['π > main', 'Pi > main'] as const

describe('synthetic titles over a pi state title', () => {
  it.each(PI_PERMISSION_TITLES)('rings the permission bell without restating %j', (title) => {
    // Why the bell alone: that extra BEL is what fires the permission notification, and the label it
    // would ride on carries no marker — the write that erased the marker in the first place.
    titles.set('pty-1', title)

    driveSyntheticTitleFromHookStatus(status('waiting', 'pi'))

    expect(hooks.ingest).toHaveBeenCalledTimes(1)
    expect(hooks.ingest.mock.calls[0][1]).toBe('\x07')
  })

  it.each(PI_IDLE_TITLES)('rings nothing for a finished turn over %j', (title) => {
    titles.set('pty-1', title)

    driveSyntheticTitleFromHookStatus(status('done', 'pi'))

    expect(hooks.ingest).not.toHaveBeenCalled()
  })

  // Why changed: upstream #36822 opted pi out of terminal-title synthesis entirely (its titlebar
  // extension paints idle/permission itself), so the label this case used to pin is retired; what
  // the fork still needs from this lane is the BEL, which is the permission notification (#226).
  it('rings the bell but writes no label over a pi pane that holds no state marker of its own', () => {
    titles.set('pty-1', '⠋ π - main')

    driveSyntheticTitleFromHookStatus(status('waiting', 'pi'))

    expect(hooks.ingest).toHaveBeenCalledTimes(1)
    expect(hooks.ingest.mock.calls[0][0]).toBe('pty-1')
    expect(hooks.ingest.mock.calls[0][1]).toBe('\x07')
  })

  // Why: the guard belongs to the `pi-compatible` identity group, so another agent's label over a
  // pi-shaped title is still delivered.
  it('labels a non-pi pane whatever its title looks like', () => {
    titles.set('pty-1', 'π ! main')

    driveSyntheticTitleFromHookStatus(status('waiting', 'hermes'))

    expect(hooks.ingest).toHaveBeenCalledTimes(1)
    expect(hooks.ingest.mock.calls[0][1]).toContain('Hermes - action required')
  })
})

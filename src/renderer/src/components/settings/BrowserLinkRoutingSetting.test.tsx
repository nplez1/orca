// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getDefaultSettings } from '../../../../shared/orca-profiles/constants'
import type * as I18nModule from '@/i18n/i18n'
import { BrowserLinkRoutingSetting } from './browser/routing/BrowserLinkRoutingSetting'

const fake = vi.hoisted(() => ({ query: '' }))

vi.mock('@/i18n/i18n', async (importOriginal) => ({
  ...(await importOriginal<typeof I18nModule>()),
  translate: (_key: string, fallback: string) => fallback
}))

vi.mock('@/store', () => {
  const getState = () => ({ settingsSearchQuery: fake.query })
  return {
    useAppStore: Object.assign(
      (selector: (state: { settingsSearchQuery: string }) => unknown) => selector(getState()),
      { getInitialState: getState, getState, subscribe: () => () => {} }
    )
  }
})

function chooser(): HTMLElement {
  return screen.getByRole('radiogroup', { name: 'Default link destination' })
}

function option(name: string): HTMLElement {
  return screen.getByRole('radio', { name })
}

function renderSetting(openLinksInApp: boolean): ReturnType<typeof vi.fn> {
  const updateSettings = vi.fn()
  render(
    <BrowserLinkRoutingSetting
      settings={{ ...getDefaultSettings('/synthetic'), openLinksInApp }}
      linkRoutingDescription="Open http(s) links in Orca's built-in browser."
      isMac
      updateSettings={updateSettings}
    />
  )
  return updateSettings
}

describe('BrowserLinkRoutingSetting', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    fake.query = ''
  })
  afterEach(cleanup)

  it('names both destinations instead of hiding the choice behind a switch', () => {
    renderSetting(true)

    expect(chooser()).toBeTruthy()
    expect(option('In-App Browser').getAttribute('aria-checked')).toBe('true')
    expect(option('System Browser').getAttribute('aria-checked')).toBe('false')
  })

  it('writes the in-app preference and answers the first-use prompt', () => {
    const updateSettings = renderSetting(false)

    fireEvent.click(option('In-App Browser'))

    expect(updateSettings).toHaveBeenCalledWith({
      openLinksInApp: true,
      openLinksInAppPreferencePrompted: true
    })
  })

  it('writes the system-browser preference and answers the first-use prompt', () => {
    const updateSettings = renderSetting(true)

    fireEvent.click(option('System Browser'))

    expect(updateSettings).toHaveBeenCalledWith({
      openLinksInApp: false,
      openLinksInAppPreferencePrompted: true
    })
  })

  it('stays hidden when the search query matches nothing here', () => {
    fake.query = 'default home page'

    renderSetting(true)

    expect(screen.queryByRole('radiogroup')).toBeNull()
  })
})

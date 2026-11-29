import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { ProviderAccountsSection } from './ProviderAccountsSection'

const Icon = (): React.JSX.Element => React.createElement('i', null)

function renderSection(
  overrides: Partial<React.ComponentProps<typeof ProviderAccountsSection>> = {}
): string {
  return renderToStaticMarkup(
    <ProviderAccountsSection
      providerId="claude"
      title="Claude"
      description="Optional account switching."
      Icon={Icon}
      enabled
      onEnabledChange={vi.fn()}
      {...overrides}
    >
      <p>section body</p>
    </ProviderAccountsSection>
  )
}

describe('ProviderAccountsSection', () => {
  it('does not mount the provider body while it is switched off', () => {
    // Why: this is the whole contract of the switch — an off provider's controls are
    // gone, so nothing they mount can read the host for a provider the user turned off.
    const html = renderSection({ enabled: false })

    expect(html).not.toContain('section body')
    expect(html).toContain('is off')
  })

  it('mounts the body and no off notice while it is switched on', () => {
    const html = renderSection()

    expect(html).toContain('section body')
    expect(html).not.toContain('is off')
  })

  it('keeps the metered copy when a provider passes no overrides', () => {
    const html = renderSection({ enabled: false })

    expect(html).toContain('Let Orca query Claude')
    expect(html).toContain('never asks Claude for usage')
  })

  it('speaks the provider-supplied copy instead, so an account-only provider never claims a usage query', () => {
    const html = renderSection({
      providerId: 'opencode',
      title: 'OpenCode',
      enabled: false,
      switchLabel: 'Show OpenCode accounts in Settings',
      switchHint: 'When off, Orca does not load OpenCode accounts on this page.',
      offNotice: 'OpenCode is off. Turn it on to manage it or sign in.'
    })

    expect(html).toContain('Show OpenCode accounts in Settings')
    expect(html).toContain('does not load OpenCode accounts on this page')
    expect(html).toContain('Turn it on to manage it or sign in.')
    expect(html).not.toContain('for usage')
  })

  it('anchors the section on the provider id search targets', () => {
    expect(renderSection({ providerId: 'antigravity' })).toContain('id="accounts-antigravity"')
  })
})

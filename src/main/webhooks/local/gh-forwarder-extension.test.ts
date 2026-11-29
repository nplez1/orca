// gh renders the extension name column with its dash as a space (`gh webhook`), so the first whitespace
// token is `gh`: a check taking that token never sees an installed extension and installs it again on every
// switch-on. The listing below is what `gh extension list` printed on gh 2.103.3.
import { describe, expect, it } from 'vitest'
import { listsGhWebhook } from './gh-forwarder-process'

describe('listsGhWebhook', () => {
  it('recognises the name column of a real listing, whatever owner installed it', () => {
    expect(listsGhWebhook('gh webhook\tcli/gh-webhook\tv0.2.0\n')).toBe(true)
    expect(
      listsGhWebhook('gh webhook\tsomeone-else/gh-webhook\tv0.2.0\ngh dash\tx/gh-dash\tv1\n')
    ).toBe(true)
    expect(listsGhWebhook('gh dash\tcli/gh-dash\tv1.0.0\n')).toBe(false)
    expect(listsGhWebhook('')).toBe(false)
    expect(listsGhWebhook('\n\n')).toBe(false)
  })
})

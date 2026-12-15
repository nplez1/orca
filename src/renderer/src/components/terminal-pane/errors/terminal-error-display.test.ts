import { describe, expect, it } from 'vitest'
import { humanizeTerminalError } from './terminal-error-display'

const CANONICAL = 'SessionNotFoundError: Session not found: abc-123'
const SWAPPED = 'Session abc-123 not found'

describe('humanizeTerminalError session absence', () => {
  it('replaces either word order with copy a user can act on, never the transport string', () => {
    for (const message of [CANONICAL, SWAPPED]) {
      const shown = humanizeTerminalError(message)
      expect(shown).not.toBe(message)
      expect(shown).not.toContain('abc-123')
    }
  })

  it('replaces a term_<hex> handle, which carries none of the separators', () => {
    expect(humanizeTerminalError('Session term_9f2c1a7b not found')).not.toContain('term_9f2c1a7b')
  })

  it('leaves a refusal whose word after Session is not a session handle alone', () => {
    expect(humanizeTerminalError('Session profile not found')).toBe('Session profile not found')
  })
})

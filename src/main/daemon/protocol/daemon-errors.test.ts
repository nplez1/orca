import { describe, expect, it } from 'vitest'
import { SessionNotFoundError, decodeDaemonResponseError } from './daemon-errors'

// Both orders exist: the daemon writes the id last, a host may write it in the middle. The pane's
// respawn path keys on the error class, so a second wording silently becomes a fatal toast.
const CANONICAL = new SessionNotFoundError('abc-123').message

describe('decodeDaemonResponseError', () => {
  it('reads the daemon word order as a session absence', () => {
    const decoded = decodeDaemonResponseError(CANONICAL)
    expect(decoded).toBeInstanceOf(SessionNotFoundError)
    expect(decoded.message).toBe(CANONICAL)
  })

  it('leaves a neighbouring refusal a protocol error', () => {
    expect(decodeDaemonResponseError('Session input closed: abc-123')).not.toBeInstanceOf(
      SessionNotFoundError
    )
  })
})

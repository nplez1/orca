import { expect, it } from 'vitest'
import { timeObjectValue, timestampMs } from './session-record-time'

it('discards timestamps outside the Date range without losing valid fractional milliseconds', () => {
  expect(timeObjectValue({ created: 1e20 }, 'created')).toBeNull()
  expect(timestampMs(8_640_000_000_000_001)).toBeNaN()
  // Why: the fork's future-skew bound rejects values far past now even inside the Date range.
  expect(timestampMs(8_640_000_000_000_000)).toBeNaN()
  expect(timestampMs(1_784_109_600_000.25)).toBe(1_784_109_600_000.25)
})

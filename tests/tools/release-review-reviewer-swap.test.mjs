import { describe, expect, it } from 'vitest'
import { REVIEWER } from '../../local/pr-body-claims.mjs'
import { syncReviewerProblems } from '../../local/release-review-packets.mjs'

describe('a reviewer swap between a sync packet and a later round', () => {
  const state = (reviewer) => ({
    rounds: [{ dir: '/packets/sync-1', packet: { reviewer } }]
  })

  it('refuses to add a round the release gate would reject, before anything is spent', () => {
    const problems = syncReviewerProblems(state({ ...REVIEWER, name: 'Opus 1.0' }))
    expect(problems).toHaveLength(1)
    expect(problems[0]).toContain('prepared for Opus 1.0')
    expect(problems[0]).toContain('/packets/sync-1')
  })

  it('lets a round follow a sync packet of the same reviewer, or of none', () => {
    expect(syncReviewerProblems(state(REVIEWER))).toEqual([])
    expect(syncReviewerProblems(state(undefined))).toEqual([])
  })
})

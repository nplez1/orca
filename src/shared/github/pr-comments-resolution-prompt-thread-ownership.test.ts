import { describe, expect, it } from 'vitest'

import { buildPRCommentsResolutionPrompt } from '../source-control/review-comments/pr-comments-resolution-prompt'

describe('buildPRCommentsResolutionPrompt thread ownership', () => {
  it('names Orca as the one that closes a thread, so the agent never assumes it did', () => {
    // Why: #166's invariant — the reviewer or the user closes a thread once they verify the fix, so the
    // agent never changes review state on any launch, including the mobile ones that resolve nothing.
    const prompt = buildPRCommentsResolutionPrompt({
      reviewKind: 'PR',
      reviewNumber: 42,
      reviewTitle: 'Fix parser',
      reviewUrl: 'https://github.com/acme/widgets/pull/42',
      groups: []
    })

    expect(prompt).toContain('Do not resolve or unresolve threads on the host')
    expect(prompt).toContain('The reviewer or the user closes a thread once they verify the fix')
  })
})

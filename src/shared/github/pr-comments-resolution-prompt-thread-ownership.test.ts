import { describe, expect, it } from 'vitest'

import { buildPRCommentsResolutionPrompt } from '../source-control/review-comments/pr-comments-resolution-prompt'

describe('buildPRCommentsResolutionPrompt thread ownership', () => {
  it('names Orca as the one that closes a thread, so the agent never assumes it did', () => {
    // Why: #166's invariant — the prompt states who closes a thread — and it names Orca because that is
    // what the desktop GitHub and GitLab launches do after the resolve-only rework (upstream #52625). The
    // prompt is shared, so a launch that does not resolve (mobile) is told the same thing; widening it to
    // say so is a change to this contract, recorded in LOCAL-PATCHES § local(sync), not a quiet edit here.
    const prompt = buildPRCommentsResolutionPrompt({
      reviewKind: 'PR',
      reviewNumber: 42,
      reviewTitle: 'Fix parser',
      reviewUrl: 'https://github.com/acme/widgets/pull/42',
      groups: []
    })

    expect(prompt).toContain('Orca resolves the selected host threads itself')
    expect(prompt).toContain('Do not resolve or unresolve threads on the host')
  })

  it('tells the agent to resolve them itself when this launch does not', () => {
    // Why: the prompt is shared by launches that resolve (desktop GitHub, GitLab) and ones that do not
    // (mobile), and a promise the launch cannot keep leaves the thread open for good.
    const prompt = buildPRCommentsResolutionPrompt({
      reviewKind: 'PR',
      reviewNumber: 42,
      reviewTitle: 'Fix parser',
      reviewUrl: 'https://github.com/acme/widgets/pull/42',
      groups: [],
      resolvesThreadsOnLaunch: false
    })

    expect(prompt).not.toContain('Orca resolves the selected host threads itself')
    expect(prompt).toContain('Resolve the selected host threads yourself')
  })
})

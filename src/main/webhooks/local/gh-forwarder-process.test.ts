// The hook-id read and the delete against gh's real argv and error shape: the supervisor's fakes pin
// how they are called, and these pin what they do — the paginated read a repo past 30 hooks takes, and
// the 404 that only stderr carries.
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ ghExec: vi.fn() }))

vi.mock('../../git/command-runner/hosted-cli/gh-exec-file', () => ({
  ghExecFileAsync: mocks.ghExec,
  ghExecFileWithScopeAsync: mocks.ghExec
}))

import { deleteGhWebhook, forwarderHookId } from './gh-forwarder-process'

const RELAY = 'https://webhook-forwarder.github.com/hook'
const hook = (id: number, url = RELAY) => ({ id, config: { url } })
const otherHook = hook(7, 'https://example.com/ci')
const failed = (stderr: string): Error =>
  Object.assign(new Error('Command failed: gh api -X DELETE repos/nplez1/orca/hooks/41'), {
    stderr
  })

beforeEach(() => {
  mocks.ghExec.mockReset()
})

describe("a repo's relay hook id", () => {
  it('reads every page, since a repo past one page answers in several slurped arrays', async () => {
    // Without --slurp these arrive as two arrays run together, which JSON.parse refuses — and the catch
    // would then leave this repo with no id, so its leftover hook could never be cleared.
    mocks.ghExec.mockResolvedValue({
      stdout: JSON.stringify([[otherHook], [hook(41)]]),
      stderr: ''
    })

    await expect(forwarderHookId('nplez1/orca')).resolves.toBe(41)
    expect(mocks.ghExec.mock.calls[0]?.[0]).toEqual([
      'api',
      'repos/nplez1/orca/hooks',
      '--paginate',
      '--slurp'
    ])
  })

  it('is null when the repo has no relay hook, however many it does have', async () => {
    mocks.ghExec.mockResolvedValue({ stdout: JSON.stringify([[otherHook]]), stderr: '' })

    await expect(forwarderHookId('nplez1/orca')).resolves.toBeNull()
  })

  it('is null rather than a throw when gh cannot answer', async () => {
    mocks.ghExec.mockRejectedValue(failed('gh: Server Error (HTTP 502)\n'))

    await expect(forwarderHookId('nplez1/orca')).resolves.toBeNull()
  })
})

describe("deleting this host's own hook", () => {
  it('deletes that one id, and nothing else', async () => {
    mocks.ghExec.mockResolvedValue({ stdout: '', stderr: '' })

    await expect(deleteGhWebhook('nplez1/orca', 41)).resolves.toBe(true)
    expect(mocks.ghExec.mock.calls[0]?.[0]).toEqual([
      'api',
      '-X',
      'DELETE',
      'repos/nplez1/orca/hooks/41'
    ])
  })

  it('counts a hook already gone as deleted, judged on stderr rather than the argv in the message', async () => {
    // gh states the status on stderr; an exec failure's message is the command line, so reading it
    // found no 404 and reported a delete that had in fact succeeded.
    mocks.ghExec.mockRejectedValue(failed('gh: Not Found (HTTP 404)\n'))

    await expect(deleteGhWebhook('nplez1/orca', 41)).resolves.toBe(true)
  })

  it('is false for any other refusal, so the id stays this host’s to try again', async () => {
    mocks.ghExec.mockRejectedValue(failed('gh: Server Error (HTTP 502)\n'))

    await expect(deleteGhWebhook('nplez1/orca', 41)).resolves.toBe(false)
  })
})

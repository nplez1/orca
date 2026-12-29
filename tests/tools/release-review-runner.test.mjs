// The claude CLI runner for a packet's slices: what it passes read-only to the reviewer, which slices
// it re-runs, and what a batch that changed the working tree voids. Split out of
// `release-review-packets.test.mjs` when the runner grew provider selection and that file hit its budget.

import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { reviewerArgs, runSlices } from '../../local/review-packets/run.mjs'
import { readReport } from '../../local/review-packets/verdict.mjs'
import { tempGitRepo } from '../../local/sync/lib/temp-git-repo.mjs'

const dirs = []
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), 'orca-review-runner-'))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

const CLAUDE_REVIEWER = {
  provider: 'claude',
  alias: 'opus',
  name: 'Claude Fixture',
  thinking: 'high'
}

const verdictAnswer = (verdict) =>
  `Reasoning.\n\n\`\`\`orca-review-verdict\n${JSON.stringify(verdict)}\n\`\`\`\n`

/** The files `--run` leaves for one slice, written directly. */
function writeRun(dir, id, { exitCode = 0, result }) {
  writeFileSync(join(dir, `run-${id}.json`), JSON.stringify({ exitCode }))
  writeFileSync(join(dir, `out-${id}.json`), JSON.stringify(result))
}
const success = (verdict, cost = 1) => ({
  type: 'result',
  subtype: 'success',
  is_error: false,
  total_cost_usd: cost,
  result: verdictAnswer(verdict)
})

describe('runner', () => {
  it('drives a claude reviewer read-only, with the packet directory added', () => {
    const args = reviewerArgs({
      addDirs: ['/git/orca-review/sync-x'],
      maxBudgetUsd: 2,
      reviewer: CLAUDE_REVIEWER
    })
    const after = (flag) => args[args.indexOf(flag) + 1]
    expect(after('--model')).toBe('opus')
    expect(after('--effort')).toBe('high')
    // Why pinned: without these the 2026-11-15 slices had their reads and git calls refused.
    expect(after('--permission-mode')).toBe('dontAsk')
    expect(after('--add-dir')).toBe('/git/orca-review/sync-x')
    expect(args).toContain('Bash(git show:*)')
    expect(after('--tools')).not.toMatch(/Edit|Write/)
    expect(after('--max-budget-usd')).toBe('2')
  })

  it('refuses a reviewer it cannot drive, naming the recording path instead', () => {
    expect(() =>
      reviewerArgs({
        addDirs: [],
        reviewer: { provider: 'agy', alias: 'neon', name: 'Neon Fixture', thinking: 'high' }
      })
    ).toThrow(/--record-slices/)
  })

  it('re-runs only the slices with no report, and records a failed one as no-report', async () => {
    const dir = scratch()
    const fake = join(dir, 'fake-claude.mjs')
    // The fake answers on stdout like `claude -p --output-format json`, and fails slice C.
    writeFileSync(
      fake,
      `#!/usr/bin/env node
let prompt = ''
process.stdin.on('data', (chunk) => { prompt += chunk })
process.stdin.on('end', () => {
  if (prompt.includes('slice C')) { process.exit(3) }
  const answer = 'ok\\n\\n\`\`\`orca-review-verdict\\n{"findings": []}\\n\`\`\`\\n'
  process.stdout.write(JSON.stringify({ subtype: 'success', is_error: false, total_cost_usd: 0.5, result: answer }))
})
`
    )
    chmodSync(fake, 0o755)
    for (const id of ['A', 'B', 'C']) {
      writeFileSync(join(dir, `prompt-${id}.txt`), `review slice ${id}`)
    }
    writeRun(dir, 'A', { result: success({ findings: [] }, 9) })
    const jobs = ['A', 'B', 'C'].map((id) => ({ id, dir, addDirs: [dir] }))
    const ran = await runSlices({
      jobs,
      cwd: dir,
      claude: fake,
      reviewer: CLAUDE_REVIEWER,
      concurrency: 2,
      timeoutMs: 30_000,
      log: () => {}
    })
    expect(ran).toEqual(['B', 'C'])
    expect(readReport(dir, 'A').cost).toBe(9)
    expect(readReport(dir, 'B').status).toBe('reported')
    expect(readReport(dir, 'C')).toMatchObject({
      status: 'no-report',
      problem: 'the CLI exited 3 (signal none)'
    })
  })

  it('re-runs one slice without reviving the rest of a tampered batch', async () => {
    const repo = tempGitRepo('orca-review-marker-')
    dirs.push(repo.dir)
    repo.commit('base', { 'src/a.ts': 'one\n' })
    const dir = scratch()
    writeFileSync(join(dir, 'prompt-A.txt'), 'review slice A')
    writeFileSync(
      join(dir, 'tree-changed.json'),
      JSON.stringify({ slices: ['A', 'B'], paths: ['src/a.ts'] })
    )
    const fake = join(dir, 'fake-claude.mjs')
    // Why the fake writes: a reviewer that changes the tree is the failure the marker records, so the
    // marker has to keep voiding the slice this run did not re-check.
    writeFileSync(
      fake,
      `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
process.stdin.resume()
process.stdin.on('end', () => {
  appendFileSync(${JSON.stringify(join(repo.dir, 'src/a.ts'))}, 'reviewer was here\\n')
  const answer = 'ok\\n\\n\`\`\`orca-review-verdict\\n{"findings": []}\\n\`\`\`\\n'
  process.stdout.write(JSON.stringify({ subtype: 'success', is_error: false, total_cost_usd: 0.1, result: answer }))
})
`
    )
    chmodSync(fake, 0o755)
    await runSlices({
      jobs: [{ id: 'A', dir, addDirs: [dir] }],
      cwd: repo.dir,
      claude: fake,
      reviewer: CLAUDE_REVIEWER,
      concurrency: 1,
      timeoutMs: 30_000,
      log: () => {}
    })
    expect(readReport(dir, 'A')).toMatchObject({
      status: 'no-report',
      problem: 'the reviewer changed the working tree during this run'
    })
    expect(readReport(dir, 'B').status).toBe('no-report')
    expect(JSON.parse(readFileSync(join(dir, 'tree-changed.json'), 'utf8')).slices).toEqual([
      'B',
      'A'
    ])
  })
})

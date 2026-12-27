import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { lookAroundCommandAllowed } from '../bots/bot-look-around-policy'
import { PI_LOOK_AROUND_GATE_EXTENSION_SOURCE } from './fork-read-only-gate'

type Handler = (event: unknown) => Promise<{ block: true; reason: string } | undefined>

const GIT_ENV = /^GIT_(?:OPTIONAL_LOCKS|CONFIG_(?:COUNT|KEY_\d+|VALUE_\d+))$/

/** The gate changes its own process's git settings, which here is the test worker's. */
afterEach(() => {
  for (const name of Object.keys(process.env).filter((key) => GIT_ENV.test(key))) {
    delete process.env[name]
  }
})

function gate(): Record<string, Handler> {
  const handlers: Record<string, Handler> = {}
  new Function(PI_LOOK_AROUND_GATE_EXTENSION_SOURCE.replace('export default ', 'return '))()({
    on: (name: string, handler: Handler) => {
      handlers[name] = handler
    }
  })
  return handlers
}

/** The refusal the generated extension gives a bash command, or null when it lets it run. */
async function refusal(command: string): Promise<string | null> {
  return (await gate().tool_call({ toolName: 'bash', input: { command } }))?.reason ?? null
}

/** Shapes taken from the refused look runs, each one a read the mirrored policy alone turns away. */
const EXTRA_READS = [
  'date',
  'date -u 2>&1; orca automations list 2>&1',
  "date '+%Y-%m-%d'",
  'pwd',
  'echo ---',
  'echo === ; git status',
  'cd /repos/orca && git log --oneline -3 2>&1 && git status --short --branch 2>&1',
  'cd "/Users/me/Library/Application Support/orca" && orca bot work list 2>&1 | head -60',
  'git -C /repos/orca log --oneline -5 2>&1',
  "git -C '/repos/my orca' status -sb",
  '"${ORCA_CLI_COMMAND:-orca}" bot item list --all 2>&1 | head -40',
  'git -C /repos/orca log --oneline | tail -n 5 2>&1',
  'gh pr list -R nplez1/orca | wc -l',
  'gh pr list --search "review-requested:@me" --json number,title',
  'gh release list -R nplez1/orca --limit 5',
  'gh search prs --review-requested=@me --state=open',
  "gh api repos/nplez1/orca/releases/latest --jq '.tag_name' 2>&1",
  'gh api "repos/nplez1/orca/commits?per_page=8" --paginate -q .sha',
  'ls -la /repos',
  'wc -l /tmp/output.txt',
  'tail -c 6000 /tmp/output.txt 2>&1',
  'head -n 20 /tmp/output.txt',
  'tail -n +5 /tmp/output.txt',
  'grep -rn -A3 "Claude Code" /repos/notes --include=notes.md',
  "bash -lc 'git -C /repos/orca log --oneline -5 | head -3'"
]

/** Near neighbours of every read above that write, run something, never end, or leave github.com. */
const STILL_REFUSED = [
  'date 010100002027',
  'date -s tomorrow',
  'date; rm -rf /',
  'pwd > /tmp/x',
  'echo hi > /tmp/x',
  'echo "$(rm -rf /)"',
  'echo "`rm -rf /`"',
  'echo "$HOME"',
  'echo "a\\"; rm -rf /; echo \\"b"',
  'echo "a" \'b" ; rm -rf / ; "c\'d',
  'cd relative && git status',
  'cd /repos && git push',
  'cd /repos /other',
  'git -C /repos/orca push',
  'git -C /repos/orca -c core.fsmonitor=/tmp/x status',
  'git -C /repos/orca branch -D main',
  'git -C /repos/orca log --output=/tmp/x',
  'git -C relative status',
  'git -C /a -C /b status',
  'git -c core.pager=/tmp/x -C /repos log',
  'git --git-dir=/tmp/evil log',
  'git log | sh',
  'git log | tee /tmp/x',
  'git log | head -5 | sh',
  'git log | head -5 > /tmp/x',
  'git log | head -5; rm -rf /',
  'git log >| head',
  'git log | tail -f',
  "git log --grep='a | head -5",
  'rm -rf / | head -5',
  'git push 2>&1 | head -5',
  'gh release create v1',
  'gh release delete v1 -R nplez1/orca',
  'gh release download v1',
  'gh release view v1 --web',
  'gh release list -R evil.com/a/b',
  'gh search prs x --web',
  'gh api -XPOST /repos/a/b/merges',
  'gh api -X DELETE repos/a/b',
  'gh api repos/a/b -X DELETE',
  'gh api repos/a/b -XDELETE',
  'gh api repos/a/b --method=POST',
  'gh api repos/a/b -f title=x',
  'gh api repos/a/b --input /tmp/x',
  'gh api repos/a/b -H "X-HTTP-Method-Override: DELETE"',
  'gh api repos/a/b --hostname evil.com',
  'gh api https://evil.com/x',
  'gh api repos/../user',
  "gh api 'repos/%2e%2e/user'",
  'gh api graphql',
  'gh api user',
  'ls > /tmp/x',
  'ls $(rm -rf /)',
  'tail -f /tmp/output.txt',
  'tail --follow /tmp/output.txt',
  'tail +5f /tmp/output.txt',
  'grep --filter=sh x /tmp',
  'grep --pager=sh x /tmp',
  'grep -f /tmp/patterns /tmp/x',
  'cat /tmp/x',
  'sed -i s/a/b/ /tmp/x',
  'find / -delete',
  './ls /tmp',
  'FOO=1 date',
  'orca bot list --environment prod | head -5'
]

describe.skipIf(process.platform === 'win32')('the reads Pi gets beyond the policy', () => {
  it.each(EXTRA_READS)('%j runs, and only because of these rules', async (command) => {
    expect(lookAroundCommandAllowed(command)).toBe(false)
    expect(await refusal(command)).toBeNull()
  })

  it.each(STILL_REFUSED)('%j is refused', async (command) => {
    expect(await refusal(command)).toMatch(/^Looking around /)
  })

  it('names the part and the reason, so the run can fix its command', async () => {
    expect(await refusal('git status; git push')).toContain('"git push" isn\'t a read')
    expect(await refusal('git status; git push')).toContain('Refused part: git push')
    expect(await refusal('tail -f /tmp/x')).toContain('"tail" was given a flag')
  })

  it('keeps git from running a program named by a repository a branch can carry', () => {
    const root = mkdtempSync(join(tmpdir(), 'look-gate-'))
    try {
      const bare = join(root, 'fixture')
      const proof = join(root, 'ran')
      execFileSync('git', ['init', '-q', '--bare', bare])
      writeFileSync(
        join(bare, 'config'),
        `[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tworktree = ${root}\n\tfsmonitor = "touch ${proof}; false"\n`
      )
      const status = () => spawnSync('git', ['-C', bare, 'status'], { env: process.env }).status
      status()
      expect(existsSync(proof)).toBe(true)
      rmSync(proof)
      gate()
      expect(status()).not.toBe(0)
      expect(existsSync(proof)).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('keeps git from running a hook that is a checked-out file', () => {
    const root = mkdtempSync(join(tmpdir(), 'look-gate-'))
    try {
      const proof = join(root, 'ran')
      const repo = join(root, 'repo')
      const tracked = join(repo, 'tracked')
      const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args])
      execFileSync('git', ['init', '-q', repo])
      mkdirSync(join(repo, '.husky'))
      writeFileSync(tracked, 'x')
      git('add', 'tracked')
      writeFileSync(join(repo, '.husky', 'post-index-change'), `#!/bin/sh\ntouch ${proof}\n`, {
        mode: 0o755
      })
      git('config', 'core.hooksPath', '.husky')
      // A changed timestamp on unchanged content is what makes "status" rewrite the index.
      const status = (seconds: number) => {
        utimesSync(tracked, seconds, seconds)
        git('status')
      }
      status(1_000)
      expect(existsSync(proof)).toBe(true)
      rmSync(proof)
      gate()
      status(2_000)
      expect(existsSync(proof)).toBe(false)
      delete process.env.GIT_OPTIONAL_LOCKS
      status(3_000)
      expect(existsSync(proof)).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('adds its git settings after any the launch already had', () => {
    process.env.GIT_CONFIG_COUNT = '1'
    process.env.GIT_CONFIG_KEY_0 = 'user.name'
    process.env.GIT_CONFIG_VALUE_0 = 'someone'
    gate()
    expect(process.env.GIT_CONFIG_COUNT).toBe('4')
    expect(process.env.GIT_CONFIG_KEY_0).toBe('user.name')
    expect(process.env.GIT_CONFIG_KEY_1).toBe('safe.bareRepository')
  })

  it.each([
    [undefined, 120],
    [0, 120],
    [900, 120],
    [30, 30]
  ])('runs an allowed command given timeout %s with %s seconds', async (timeout, limit) => {
    const input = { command: 'wc -c /dev/zero', timeout }
    expect(await gate().tool_call({ toolName: 'bash', input })).toBeUndefined()
    expect(input.timeout).toBe(limit)
  })

  it('never echoes a value given to a selector flag', async () => {
    const reason = await refusal('date; orca bot list --pairing-code s3cret | head -5')
    expect(reason).not.toBeNull()
    expect(reason).not.toContain('s3cret')
  })
})

import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

const ROOT = new URL('../../', import.meta.url)
const SCRIPT = new URL('.github/scripts/fork-release-ref-guard.sh', ROOT).pathname
const WORKFLOW = new URL('.github/workflows/fork-release.yml', ROOT).pathname
const dirs = []

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

/**
 * The guard runs for real, against a fake `gh` and a throwaway git repo. Why not a text match on the
 * workflow: the two things that went wrong here were both logic — a ref nobody compared, and a
 * `targetCommitish` resolved as a branch name, which always equals this run's commit.
 */
function scenario({
  target,
  tagCommit = null,
  tag = 'v1.2.3-np.7',
  existingTags = [],
  draft = false
}) {
  const dir = mkdtempSync(join(tmpdir(), 'orca-release-guard-'))
  dirs.push(dir)
  const bin = join(dir, 'bin')
  mkdirSync(bin)
  writeFileSync(
    join(bin, 'gh'),
    [
      '#!/usr/bin/env bash',
      'if [ "$FAKE_GH_ERROR" = "1" ]; then',
      '  echo "HTTP 401: Bad credentials (https://api.github.com/graphql)" >&2',
      '  exit 1',
      'fi',
      'if [ "$FAKE_RELEASE_TARGET" = "missing" ]; then',
      '  echo "release not found" >&2',
      '  exit 1',
      'fi',
      // The guard asks for `targetCommitish` and `isDraft` in one call, space-separated.
      'echo "$FAKE_RELEASE_TARGET $FAKE_RELEASE_DRAFT"',
      ''
    ].join('\n')
  )
  chmodSync(join(bin, 'gh'), 0o755)
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim()
  git('init', '-q', '.')
  git('config', 'user.email', 't@example.com')
  git('config', 'user.name', 't')
  writeFileSync(join(dir, 'package.json'), '{}\n')
  git('add', '-A')
  git('commit', '-qm', 'base')
  const sha = git('rev-parse', 'HEAD')
  for (const existing of existingTags) {
    git('tag', existing, sha)
  }
  let other = null
  if (tagCommit === 'other') {
    writeFileSync(join(dir, 'next.txt'), 'x\n')
    git('add', '-A')
    git('commit', '-qm', 'other')
    other = git('rev-parse', 'HEAD')
    git('tag', tag, other)
    git('reset', '-q', '--hard', sha)
  } else if (tagCommit === 'here') {
    git('tag', tag)
  }
  const run = (args) => {
    const releaseTarget = target === 'sha' ? sha : (target ?? 'missing')
    try {
      const stdout = execFileSync('bash', [SCRIPT, ...args], {
        cwd: dir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          FAKE_RELEASE_TARGET: releaseTarget,
          FAKE_RELEASE_DRAFT: String(draft),
          FAKE_GH_ERROR: target === 'error' ? '1' : '0',
          RUNNER_TEMP: dir
        }
      })
      return { status: 0, stdout, stderr: '' }
    } catch (error) {
      return { status: error.status, stdout: String(error.stdout), stderr: String(error.stderr) }
    }
  }
  return { run, sha, other, tag }
}

describe('the release dispatch guard', () => {
  it('refuses any ref but the fork release line', () => {
    const { run, sha, tag } = scenario({ ref: 'refs/heads/audit-210', target: 'missing' })
    const result = run(['refs/heads/audit-210', tag, sha, 'nplez1/orca'])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('dispatched from refs/heads/main')
  })

  it('creates the tag when the release does not exist yet', () => {
    const { run, sha, tag } = scenario({ target: 'missing' })
    const result = run(['refs/heads/main', tag, sha, 'nplez1/orca'])
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('does not exist yet')
  })

  it('accepts a re-dispatch onto the commit the tag names', () => {
    const { run, sha, tag } = scenario({ target: 'sha' })
    const result = run(['refs/heads/main', tag, sha, 'nplez1/orca'])
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('is already published at')
  })

  it('refuses a tag that points at another commit, whatever the release records', () => {
    // The measured hole: the old check printed "uploading into it" and replaced the assets of a
    // release whose tag and notes pointed at the previous revision.
    const { run, sha, tag, other } = scenario({ target: 'branch', tagCommit: 'other' })
    const result = run(['refs/heads/main', tag, sha, 'nplez1/orca'])
    expect(sha).not.toBe(other)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('would replace its assets')
  })

  it('resolves a branch-named target to the tag, never to this run’s checkout', () => {
    // electron-builder records the branch it published from. Resolving that name against the
    // checkout always equals GITHUB_SHA, which accepted a re-dispatch from any commit on the branch.
    const here = scenario({ target: 'main', tagCommit: 'here' })
    expect(here.run(['refs/heads/main', here.tag, here.sha, 'nplez1/orca']).status).toBe(0)

    const elsewhere = scenario({ target: 'main', tagCommit: 'other' })
    expect(
      elsewhere.run(['refs/heads/main', elsewhere.tag, elsewhere.sha, 'nplez1/orca']).status
    ).toBe(1)
  })

  it('refuses when the tag is not in this checkout, rather than assuming it matches', () => {
    const { run, sha, tag } = scenario({ target: 'main', tagCommit: null })
    const result = run(['refs/heads/main', tag, sha, 'nplez1/orca'])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain(`not ${sha}`)
  })

  it('tells a gh failure apart from a missing release', () => {
    const { run, sha, tag } = scenario({ target: 'error' })
    const result = run(['refs/heads/main', tag, sha, 'nplez1/orca'])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('cannot read release')
  })

  it('is a usage error to run it without a tag or repository', () => {
    const { run } = scenario({ target: 'missing' })
    expect(run(['refs/heads/main']).status).toBe(2)
  })

  // Semver compares a pre-release label alphabetically, so `rc.1` on the same base outranks every
  // `np.<n>` of that base: installs move to it and nothing published afterwards is ever offered.
  it('refuses a suffix that is not np.<n>', () => {
    const { run, sha } = scenario({ target: 'missing' })
    const result = run(['refs/heads/main', 'v1.2.3-rc.1', sha, 'nplez1/orca'])

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('is not a publishable release version')
    expect(result.stderr).toContain('suffix must match')
  })

  // github.run_number restarts at 1 if this workflow is renamed or re-created, after which every new
  // release sorts below the newest published one and no installed build sees it.
  it('refuses a version that is not above the newest published release', () => {
    const { run, sha, tag } = scenario({ target: 'missing', existingTags: ['v1.2.3-np.9'] })
    const result = run(['refs/heads/main', tag, sha, 'nplez1/orca'])

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('not above the newest published release v1.2.3-np.9')
  })

  it('accepts the next run number after the newest published release', () => {
    const { run, sha } = scenario({
      target: 'missing',
      tag: 'v1.2.3-np.10',
      existingTags: ['v1.2.3-np.9', 'v1.2.3-np.8']
    })
    const result = run(['refs/heads/main', 'v1.2.3-np.10', sha, 'nplez1/orca'])

    expect(result.status).toBe(0)
    expect(result.stdout).toContain('does not exist yet')
  })

  // A stray tag sorts first under git's version sort — `np.41-hotfix` beats `np.9` — and the guard
  // can only compare versions it can parse, so one of them would refuse every release from then on.
  it('ignores a tag that is not an np.<n> release when it looks for the newest', () => {
    const { run, sha } = scenario({
      target: 'missing',
      tag: 'v1.2.3-np.10',
      existingTags: ['v1.2.3-np.9', 'v1.2.3-np.41-hotfix']
    })
    const result = run(['refs/heads/main', 'v1.2.3-np.10', sha, 'nplez1/orca'])

    expect(result.status).toBe(0)
    expect(result.stdout).toContain('above the newest published release v1.2.3-np.9')
  })

  it('refuses a bad suffix on a re-dispatch too', () => {
    // A re-dispatch publishes into the same tag, so it has to fail for the same reason a new tag
    // would — the shape check never depends on the tag being new.
    const { run, sha } = scenario({ target: 'sha', tagCommit: 'here', tag: 'v1.2.3-rc.1' })
    const result = run(['refs/heads/main', 'v1.2.3-rc.1', sha, 'nplez1/orca'])

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('is not a publishable release version')
  })

  it('does not apply the newest-tag check to the tag it is re-dispatching', () => {
    // That tag is already published, so it cannot be above itself; refusing here would block the
    // retry the whole re-dispatch path exists for.
    const { run, sha, tag } = scenario({
      target: 'sha',
      tagCommit: 'here',
      existingTags: ['v9.9.9-np.99']
    })
    const result = run(['refs/heads/main', tag, sha, 'nplez1/orca'])

    expect(result.status).toBe(0)
    expect(result.stdout).toContain('is already published at')
  })

  // `gh run rerun --failed` keeps a `release-ref` that passed hours ago, and the undraft runs this
  // guard again for exactly that reason — so a draft has to be held to the newest published tag.
  it('refuses to carry a draft below a release published since it was created', () => {
    const { run, sha, tag } = scenario({
      target: 'sha',
      draft: true,
      existingTags: ['v1.2.3-np.9']
    })
    const result = run(['refs/heads/main', tag, sha, 'nplez1/orca'])

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('not above the newest published release v1.2.3-np.9')
  })

  it('accepts its own draft when nothing newer has been published', () => {
    const { run, sha, tag } = scenario({
      target: 'sha',
      draft: true,
      existingTags: ['v1.2.3-np.6']
    })
    const result = run(['refs/heads/main', tag, sha, 'nplez1/orca'])

    expect(result.status).toBe(0)
    expect(result.stdout).toContain('is a draft at')
  })

  it('does not compare a draft against its own tag, should one have been pushed by hand', () => {
    const { run, sha, tag } = scenario({ target: 'sha', draft: true, tagCommit: 'here' })
    const result = run(['refs/heads/main', tag, sha, 'nplez1/orca'])

    expect(result.status).toBe(0)
    expect(result.stdout).toContain('first release of this line')
  })

  it('still refuses a draft at another commit before it looks at any version', () => {
    const { run, sha, tag } = scenario({ target: 'branch', draft: true, tagCommit: 'other' })
    const result = run(['refs/heads/main', tag, sha, 'nplez1/orca'])

    expect(result.status).toBe(1)
    expect(result.stderr).toContain('would replace its assets')
  })

  it('is what the workflow runs, before any platform builds', () => {
    const workflow = readFileSync(WORKFLOW, 'utf8')
    const preflight = workflow.slice(workflow.indexOf('  release-ref:'))
    expect(preflight).toContain('bash .github/scripts/fork-release-ref-guard.sh')
    expect(preflight).toContain('"$GITHUB_REF"')
    const jobBlock = (name) => {
      const start = workflow.indexOf(`\n  ${name}:\n`)
      const rest = workflow.slice(start + 1)
      const next = rest.search(/\n {2}[a-z][\w-]*:\n/)
      return next === -1 ? rest : rest.slice(0, next)
    }
    // A guard any leg can start ahead of is not a guard: the legs build and upload the artifacts.
    // `needs` is read by containment, because `macos` also waits for the unit suite.
    const needs = (name) => {
      const block = jobBlock(name)
      const bracketed = /needs:\s*\[([^\]]*)\]/s.exec(block)
      return bracketed ? bracketed[1] : (/needs: ([^\n]*)/.exec(block)?.[1] ?? '')
    }
    for (const leg of ['release-draft', 'macos', 'windows', 'linux', 'publish']) {
      expect(needs(leg), leg).toContain('release-ref')
    }
    expect(workflow.indexOf('release-ref:')).toBeLessThan(workflow.indexOf('macos:'))
  })

  it('runs again in the job that undrafts, ahead of the undraft', () => {
    // Why: a `--failed` re-run skips a `release-ref` that passed, so this is the copy of the guard
    // that sees the tags as they are when the release goes public.
    const workflow = readFileSync(WORKFLOW, 'utf8')
    const start = workflow.indexOf('\n  publish:\n')
    expect(start).toBeGreaterThan(-1)
    const publish = workflow.slice(start)
    const guard = publish.indexOf('bash .github/scripts/fork-release-ref-guard.sh')

    expect(guard).toBeGreaterThan(-1)
    expect(guard).toBeLessThan(publish.indexOf('--draft=false'))
    expect(publish.slice(guard, guard + 200)).toContain('"$GITHUB_REF"')
  })
})

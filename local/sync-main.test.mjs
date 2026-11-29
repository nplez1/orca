// `sync-main` moves `main`, so the two things worth pinning are the refusals and the one write it is
// allowed to make. The refusals are pure decisions over a snapshot; the write is exercised end to end
// against fixture repositories on this disk, which is the only way to prove a fast-forward landed and
// that nothing else moved.
//
//   node --test local/sync-main.test.mjs
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  FORBIDDEN_GIT_ARGS,
  FORWARD_ARGS,
  assertSafeGitArgs,
  judgeSync,
  parseStatus,
  syncMain,
  worktreeHolding
} from './sync-main.mjs'

function codes(decision) {
  return decision.reasons.map((reason) => reason.code)
}

test('a clean tree that is only behind is a fast-forward', () => {
  const decision = judgeSync({ currentBranch: 'main', behind: 3 })
  assert.equal(decision.action, 'fast-forward')
  assert.deepEqual(codes(decision), [])
  assert.equal(decision.behind, 3)
})

test('a clean tree level with the remote is already current', () => {
  assert.equal(judgeSync({ currentBranch: 'main' }).action, 'current')
})

test('a divergent main refuses and names both halves of the divergence', () => {
  const decision = judgeSync({ currentBranch: 'main', ahead: 2, behind: 5 })
  assert.equal(decision.action, 'refuse')
  assert.deepEqual(codes(decision), ['diverged'])
  assert.match(decision.reasons[0].message, /2 commit\(s\) the fork lacks, 5 it has/)
})

test('a main the fork has not accepted refuses: it is not a fast-forward either way', () => {
  const decision = judgeSync({ currentBranch: 'main', ahead: 1 })
  assert.equal(decision.action, 'refuse')
  assert.deepEqual(codes(decision), ['ahead-only'])
})

test('an uncommitted change to a tracked path refuses, and the path is printed', () => {
  const decision = judgeSync({
    currentBranch: 'main',
    behind: 1,
    status: { tracked: ['src/main/app.ts', 'local/gate-unit.mjs'], untracked: [] }
  })
  assert.equal(decision.action, 'refuse')
  assert.deepEqual(codes(decision), ['dirty-tree'])
  assert.match(decision.reasons[0].message, /src\/main\/app\.ts, local\/gate-unit\.mjs/)
})

test('an untracked path alone does not refuse: a fast-forward aborts rather than overwrite it', () => {
  const decision = judgeSync({
    currentBranch: 'main',
    behind: 1,
    status: { tracked: [], untracked: ['scratch.log'] }
  })
  assert.equal(decision.action, 'fast-forward')
  assert.deepEqual(decision.untracked, ['scratch.log'])
})

test('the wrong branch, a detached head and an operation in progress each refuse by name', () => {
  assert.deepEqual(codes(judgeSync({ currentBranch: 'feat/x' })), ['branch-mismatch'])
  assert.deepEqual(codes(judgeSync({ currentBranch: null, detachedAt: 'abc1234' })), [
    'detached-head'
  ])
  assert.deepEqual(codes(judgeSync({ currentBranch: 'main', inProgress: ['rebase'] })), [
    'operation-in-progress'
  ])
})

test('a missing remote ref refuses instead of guessing what to fast-forward to', () => {
  const decision = judgeSync({ currentBranch: 'main', remoteRefKnown: false })
  assert.equal(decision.action, 'refuse')
  assert.deepEqual(codes(decision), ['no-remote-ref'])
})

test('the only write is `git merge --ff-only`, and every destructive verb is refused before it runs', () => {
  assert.deepEqual(FORWARD_ARGS, ['merge', '--ff-only'])
  assert.deepEqual(
    assertSafeGitArgs(['rev-list', '--left-right', '--count', 'origin/main...HEAD']),
    ['rev-list', '--left-right', '--count', 'origin/main...HEAD']
  )
  for (const forbidden of FORBIDDEN_GIT_ARGS) {
    assert.throws(() => assertSafeGitArgs(['merge', forbidden]), /not a fast-forward/)
  }
  assert.throws(() => assertSafeGitArgs(['reset', '--hard']), /not a fast-forward/)
})

test('status parsing separates a change to a tracked path from an untracked one', () => {
  assert.deepEqual(parseStatus(' M src/a.ts\n?? scratch.log\nA  src/b.ts\n'), {
    tracked: ['src/a.ts', 'src/b.ts'],
    untracked: ['scratch.log']
  })
  assert.deepEqual(parseStatus(''), { tracked: [], untracked: [] })
})

test('a worktree listing names the path that holds main, and the one that does not', () => {
  const listing = [
    'worktree /a/one',
    'HEAD 1111111111111111111111111111111111111111',
    'branch refs/heads/feat/x',
    '',
    'worktree /a/two',
    'HEAD 2222222222222222222222222222222222222222',
    'branch refs/heads/main',
    ''
  ].join('\n')
  assert.equal(worktreeHolding(listing, 'main'), '/a/two')
  assert.equal(worktreeHolding(listing, 'mainline'), null)
})

/* ---------------------------------------------------------------- fixture repositories */

function fixtureEnv(root) {
  return {
    ...process.env,
    HOME: root,
    GIT_CONFIG_GLOBAL: join(root, 'gitconfig'),
    GIT_CONFIG_SYSTEM: join(root, 'gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'Fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.com',
    GIT_COMMITTER_NAME: 'Fixture',
    GIT_COMMITTER_EMAIL: 'fixture@example.com'
  }
}

function gitIn(cwd, env, args) {
  return execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim()
}

function commitIn(cwd, env, file, contents, message) {
  writeFileSync(join(cwd, file), contents)
  gitIn(cwd, env, ['add', file])
  gitIn(cwd, env, ['commit', '-m', message])
}

/** A bare "fork", a second clone that plays the fork's own pushes, and the checkout under test. */
function fixtureRepos(t) {
  const root = mkdtempSync(join(tmpdir(), 'orca-sync-main-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeFileSync(join(root, 'gitconfig'), '')
  const env = fixtureEnv(root)
  gitIn(root, env, ['init', '--bare', '-b', 'main', 'origin.git'])
  gitIn(root, env, ['clone', join(root, 'origin.git'), join(root, 'pusher')])
  commitIn(join(root, 'pusher'), env, 'seed.txt', 'first\n', 'seed')
  gitIn(join(root, 'pusher'), env, ['push', 'origin', 'main'])
  gitIn(root, env, ['clone', join(root, 'origin.git'), join(root, 'work')])
  return { root, env, work: join(root, 'work'), pusher: join(root, 'pusher') }
}

test('a fork that moved ahead fast-forwards the checkout onto the fork head', (t) => {
  const { env, work, pusher } = fixtureRepos(t)
  commitIn(pusher, env, 'second.txt', 'second\n', 'second')
  gitIn(pusher, env, ['push', 'origin', 'main'])
  const pushed = gitIn(pusher, env, ['rev-parse', 'HEAD'])

  const report = syncMain({ root: work, env, options: {} })
  assert.equal(report.action, 'fast-forwarded')
  assert.equal(report.behind, 1)
  assert.equal(gitIn(work, env, ['rev-parse', 'HEAD']), pushed)
  assert.equal(gitIn(work, env, ['rev-parse', '--abbrev-ref', 'HEAD']), 'main')
})

test('a local commit the fork does not have is refused, and the commit survives', (t) => {
  const { env, work, pusher } = fixtureRepos(t)
  commitIn(pusher, env, 'theirs.txt', 'theirs\n', 'theirs')
  gitIn(pusher, env, ['push', 'origin', 'main'])
  commitIn(work, env, 'mine.txt', 'mine\n', 'mine')
  const mine = gitIn(work, env, ['rev-parse', 'HEAD'])

  const report = syncMain({ root: work, env, options: {} })
  assert.equal(report.action, 'refuse')
  assert.deepEqual(
    report.reasons.map((reason) => reason.code),
    ['diverged']
  )
  assert.equal(gitIn(work, env, ['rev-parse', 'HEAD']), mine)
})

test('an uncommitted change stops the fast-forward before git is asked to move anything', (t) => {
  const { env, work, pusher } = fixtureRepos(t)
  commitIn(pusher, env, 'theirs.txt', 'theirs\n', 'theirs')
  gitIn(pusher, env, ['push', 'origin', 'main'])
  const before = gitIn(work, env, ['rev-parse', 'HEAD'])
  writeFileSync(join(work, 'seed.txt'), 'edited\n')

  const report = syncMain({ root: work, env, options: {} })
  assert.equal(report.action, 'refuse')
  assert.deepEqual(
    report.reasons.map((reason) => reason.code),
    ['dirty-tree']
  )
  assert.equal(gitIn(work, env, ['rev-parse', 'HEAD']), before)
})

test('--dry-run reports the fast-forward it would make and moves nothing', (t) => {
  const { env, work, pusher } = fixtureRepos(t)
  commitIn(pusher, env, 'second.txt', 'second\n', 'second')
  gitIn(pusher, env, ['push', 'origin', 'main'])
  const before = gitIn(work, env, ['rev-parse', 'HEAD'])

  const report = syncMain({ root: work, env, options: { dryRun: true } })
  assert.equal(report.action, 'fast-forward')
  assert.equal(report.behind, 1)
  assert.equal(gitIn(work, env, ['rev-parse', 'HEAD']), before)
})

test('--no-fetch judges only what is already fetched, and says so', (t) => {
  const { env, work, pusher } = fixtureRepos(t)
  commitIn(pusher, env, 'second.txt', 'second\n', 'second')
  gitIn(pusher, env, ['push', 'origin', 'main'])

  const stale = syncMain({ root: work, env, options: { fetch: false, dryRun: true } })
  assert.equal(stale.action, 'current')

  const fetched = syncMain({ root: work, env, options: { dryRun: true } })
  assert.equal(fetched.action, 'fast-forward')
})

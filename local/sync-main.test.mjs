// `sync-main` moves `main`, so the two things worth pinning are the refusals and the one write it is
// allowed to make. The refusals are pure decisions over a snapshot; the write and each refusal that
// depends on the tree are exercised end to end against fixture repositories on this disk, which is the
// only way to prove a fast-forward landed and that nothing else moved.
//
//   node --test local/sync-main.test.mjs
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  ALLOWED_COMMANDS,
  FORWARD_ARGS,
  advertisedHead,
  assertName,
  assertSafeGitArgs,
  judgeSync,
  parseArgs,
  parseCounts,
  parseStatus,
  syncMain,
  worktreeHolding
} from './sync-main.mjs'

const codes = (decision) => decision.reasons.map((reason) => reason.code)

test('a clean tree that is only behind is a fast-forward', () => {
  const decision = judgeSync({ currentBranch: 'main', behind: 3 })
  assert.equal(decision.action, 'fast-forward')
  assert.deepEqual(codes(decision), [])
  assert.equal(decision.behind, 3)
})

test('a clean tree level with the fork is already current', () => {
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

test('the refusal says which worktree holds the branch it cannot move', () => {
  const decision = judgeSync({ currentBranch: 'side', worktreeOfBranch: '/repo/side' })
  assert.deepEqual(codes(decision), ['branch-mismatch', 'branch-held-elsewhere'])
  assert.match(decision.reasons[1].message, /checked out at \/repo\/side/)
})

test('a missing remote ref refuses instead of guessing what to fast-forward to', () => {
  const decision = judgeSync({ currentBranch: 'main', remoteRefKnown: false })
  assert.equal(decision.action, 'refuse')
  assert.deepEqual(codes(decision), ['no-remote-ref'])
})

test('the only write is `git merge --ff-only <sha>`, and the read set is closed', () => {
  assert.deepEqual(FORWARD_ARGS, ['merge', '--ff-only'])
  assert.deepEqual([...ALLOWED_COMMANDS].sort(), [
    'fetch',
    'ls-remote',
    'merge',
    'rev-list',
    'rev-parse',
    'status',
    'worktree'
  ])
  assert.deepEqual(assertSafeGitArgs(['merge', '--ff-only', 'abc1234']), [
    'merge',
    '--ff-only',
    'abc1234'
  ])
})

test('every destructive shape is refused, including the ones a denylist missed', () => {
  for (const args of [
    ['reset', '--hard', 'origin/main'],
    ['checkout', 'main'],
    ['update-ref', 'refs/heads/main', 'abc'],
    ['branch', '-D', 'main'],
    ['push', 'origin', 'main'],
    ['worktree', 'add', '/tmp/x', 'main'],
    ['worktree', 'remove', '/tmp/x'],
    ['fetch', '--force', 'origin'],
    ['fetch', '--prune', 'origin'],
    ['fetch', '--upload-pack=evil', 'origin'],
    ['fetch', 'origin', 'refs/heads/main:refs/heads/main'],
    ['merge', '--no-ff', 'origin/main'],
    ['merge', 'abc1234'],
    ['merge', '--ff-only', '--abort'],
    ['merge', '--ff-only', 'origin/main'],
    ['fetch', '+refs/heads/*:refs/heads/*'],
    ['merge', '--ff-only', '--force-with-lease'],
    ['fetch', '--no-tags', '--no-prune', '--upload-pack=evil', 'refs/heads/x:refs/remotes/o/x'],
    ['ls-remote', '--heads', 'origin', '--upload-pack=evil'],
    ['rev-list', '--left-right', '--count', 'origin/main...HEAD'],
    ['rev-parse', '-c', 'core.hooksPath=/tmp']
  ]) {
    assert.throws(() => assertSafeGitArgs(args), undefined, args.join(' '))
  }
  // The shapes the program actually runs have to be admitted, or the guard would block it.
  for (const args of [
    ['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/main'],
    ['status', '--porcelain'],
    ['worktree', 'list', '--porcelain'],
    ['rev-list', '--left-right', '--count', 'abc1234...HEAD'],
    ['ls-remote', '--heads', 'origin', 'refs/heads/main'],
    [
      'fetch',
      '--no-tags',
      '--no-prune',
      '--refmap=',
      'origin',
      'refs/heads/main:refs/remotes/origin/main'
    ],
    ['merge', '--ff-only', 'abc1234']
  ]) {
    assert.deepEqual(assertSafeGitArgs(args), args)
  }
})

test('a remote or branch that could read as an option is refused before git sees it', () => {
  assert.equal(assertName('origin', 'remote'), 'origin')
  assert.throws(() => assertName('--upload-pack=evil', 'remote'), /not a plain ref name/)
  assert.throws(() => assertName('-x', 'branch'), /not a plain ref name/)
  assert.throws(() => assertName('a b', 'branch'), /not a plain ref name/)
})

test('porcelain keeps its first line intact, so the refusal names the real path', () => {
  assert.deepEqual(parseStatus(' M seed.txt\n?? scratch.log\nA  src/b.ts\n'), {
    tracked: ['seed.txt', 'src/b.ts'],
    untracked: ['scratch.log']
  })
  assert.deepEqual(parseStatus(''), { tracked: [], untracked: [] })
})

test('a count is two integers or nothing at all', () => {
  assert.deepEqual(parseCounts('3\t7'), { behind: 3, ahead: 7 })
  assert.deepEqual(parseCounts('0 0\n'), { behind: 0, ahead: 0 })
  assert.equal(parseCounts(''), null)
  assert.equal(parseCounts('3'), null)
  assert.equal(parseCounts('3 x'), null)
})

test('the fork head is taken out of a ls-remote listing', () => {
  const listing = 'aaa\trefs/heads/main\nbbb\trefs/heads/nplez1/x\n'
  assert.equal(advertisedHead(listing, 'main'), 'aaa')
  assert.equal(advertisedHead(listing, 'release'), null)
})

test('a worktree listing names the path that holds a branch, and the one that does not', () => {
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

test('the flags parse, and a value containing "=" stays whole', () => {
  assert.deepEqual(parseArgs(['--dry-run', '--remote=upstream', '--branch', 'trunk', '--json']), {
    dryRun: true,
    fetch: true,
    remote: 'upstream',
    branch: 'trunk',
    json: true,
    help: false
  })
  assert.equal(parseArgs(['--branch=ma=in']).branch, 'ma=in')
  assert.throws(() => parseArgs(['--nope']), /unknown argument/)
  assert.throws(() => parseArgs(['--remote']), /needs a value/)
  assert.throws(() => parseArgs(['--remote', '--json']), /needs a value/)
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

/** A bare "fork", a clone that plays the fork's own pushes, and the checkout under test. */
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

function pushFromFork(pusher, env, file = 'second.txt') {
  commitIn(pusher, env, file, `${file}\n`, file)
  gitIn(pusher, env, ['push', 'origin', 'main'])
  return gitIn(pusher, env, ['rev-parse', 'HEAD'])
}

test('a fork that moved ahead fast-forwards the checkout onto the fork head', (t) => {
  const { env, work, pusher } = fixtureRepos(t)
  const pushed = pushFromFork(pusher, env)
  const report = syncMain({ root: work, env, options: {} })
  assert.equal(report.action, 'fast-forwarded')
  assert.equal(report.behind, 1)
  assert.equal(gitIn(work, env, ['rev-parse', 'HEAD']), pushed)
  assert.equal(gitIn(work, env, ['rev-parse', '--abbrev-ref', 'HEAD']), 'main')
})

test('a local commit the fork does not have is refused, and the commit survives', (t) => {
  const { env, work, pusher } = fixtureRepos(t)
  pushFromFork(pusher, env, 'theirs.txt')
  commitIn(work, env, 'mine.txt', 'mine\n', 'mine')
  const mine = gitIn(work, env, ['rev-parse', 'HEAD'])
  const report = syncMain({ root: work, env, options: {} })
  assert.equal(report.action, 'refuse')
  assert.deepEqual(codes(report), ['diverged'])
  assert.equal(gitIn(work, env, ['rev-parse', 'HEAD']), mine)
})

test('a main that is ahead only is refused', (t) => {
  const { env, work } = fixtureRepos(t)
  commitIn(work, env, 'mine.txt', 'mine\n', 'mine')
  const report = syncMain({ root: work, env, options: {} })
  assert.equal(report.action, 'refuse')
  assert.deepEqual(codes(report), ['ahead-only'])
})

test('an uncommitted change stops the fast-forward and names the path it read', (t) => {
  const { env, work, pusher } = fixtureRepos(t)
  pushFromFork(pusher, env, 'theirs.txt')
  const before = gitIn(work, env, ['rev-parse', 'HEAD'])
  writeFileSync(join(work, 'seed.txt'), 'edited\n')
  const report = syncMain({ root: work, env, options: {} })
  assert.equal(report.action, 'refuse')
  assert.deepEqual(codes(report), ['dirty-tree'])
  assert.match(report.reasons[0].message, /: seed\.txt$/)
  assert.equal(gitIn(work, env, ['rev-parse', 'HEAD']), before)
})

test('a detached head is refused', (t) => {
  const { env, work } = fixtureRepos(t)
  gitIn(work, env, ['checkout', '--detach'])
  const report = syncMain({ root: work, env, options: {} })
  assert.equal(report.action, 'refuse')
  assert.deepEqual(codes(report), ['detached-head'])
})

test('a main checked out in another worktree is refused, and the path is named', (t) => {
  const { root, env, work } = fixtureRepos(t)
  gitIn(work, env, ['checkout', '-b', 'side'])
  gitIn(work, env, ['worktree', 'add', join(root, 'held'), 'main'])
  const report = syncMain({ root: work, env, options: {} })
  assert.equal(report.action, 'refuse')
  assert.deepEqual(codes(report), ['branch-mismatch', 'branch-held-elsewhere'])
  assert.match(report.reasons[1].message, /checked out at/)
})

test('a merge in progress is refused', (t) => {
  const { env, work, pusher } = fixtureRepos(t)
  pushFromFork(pusher, env, 'theirs.txt')
  writeFileSync(join(work, '.git', 'MERGE_HEAD'), `${gitIn(pusher, env, ['rev-parse', 'HEAD'])}\n`)
  const report = syncMain({ root: work, env, options: {} })
  assert.equal(report.action, 'refuse')
  assert.ok(codes(report).includes('operation-in-progress'))
})

test('an untracked file that would be overwritten is reported, never clobbered', (t) => {
  const { env, work, pusher } = fixtureRepos(t)
  const pushed = pushFromFork(pusher, env, 'notes.txt')
  const before = gitIn(work, env, ['rev-parse', 'HEAD'])
  writeFileSync(join(work, 'notes.txt'), 'mine\n')
  const report = syncMain({ root: work, env, options: {} })
  assert.equal(report.action, 'cannot-tell')
  assert.deepEqual(codes(report), ['fast-forward-failed'])
  assert.equal(gitIn(work, env, ['rev-parse', 'HEAD']), before)
  assert.equal(gitIn(work, env, ['rev-parse', 'origin/main']), pushed)
})

test('a branch the fork does not have is refused, not reported as a network problem', (t) => {
  const { env, work } = fixtureRepos(t)
  const report = syncMain({ root: work, env, options: { branch: 'release' } })
  assert.equal(report.action, 'refuse')
  assert.ok(codes(report).includes('no-remote-ref'))
})

test('--dry-run writes nothing at all, not even a fetch', (t) => {
  const { env, work, pusher } = fixtureRepos(t)
  const seed = gitIn(work, env, ['rev-parse', 'origin/main'])
  const pushed = pushFromFork(pusher, env)
  const before = gitIn(work, env, ['rev-parse', 'HEAD'])

  const dry = syncMain({ root: work, env, options: { dryRun: true } })
  assert.equal(dry.action, 'cannot-tell')
  assert.deepEqual(codes(dry), ['remote-commit-absent'])
  assert.equal(dry.remoteHead, pushed)
  assert.equal(gitIn(work, env, ['rev-parse', 'HEAD']), before)
  assert.equal(gitIn(work, env, ['rev-parse', 'origin/main']), seed)

  gitIn(work, env, ['fetch', 'origin'])
  const after = syncMain({ root: work, env, options: { dryRun: true } })
  assert.equal(after.action, 'fast-forward')
  assert.equal(after.behind, 1)
  assert.equal(gitIn(work, env, ['rev-parse', 'HEAD']), before)
})

test('--no-fetch judges the refs already fetched, and never claims to be current when stale', (t) => {
  const { env, work, pusher } = fixtureRepos(t)
  assert.equal(syncMain({ root: work, env, options: { fetch: false } }).action, 'current')

  pushFromFork(pusher, env)
  const stale = syncMain({ root: work, env, options: { fetch: false } })
  assert.equal(stale.action, 'cannot-tell')
  assert.deepEqual(codes(stale), ['remote-commit-absent'])

  assert.equal(syncMain({ root: work, env, options: {} }).action, 'fast-forwarded')
})

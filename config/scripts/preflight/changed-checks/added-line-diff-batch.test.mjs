import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { readPatchByFile, splitPatchByFile } from './added-line-diff-batch.mjs'
import { collectAddedLineRanges } from './check-changed-code-quality.mjs'

const roots = []

function git(root, ...args) {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
    cwd: root,
    encoding: 'utf8'
  })
}

function repository(files) {
  const root = mkdtempSync(path.join(tmpdir(), 'added-line-batch-'))
  roots.push(root)
  git(root, 'init', '-q', '-b', 'main')
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
    writeFileSync(path.join(root, file), text)
  }
  git(root, 'add', '-A')
  git(root, 'commit', '-qm', 'base')
  return { root, base: git(root, 'rev-parse', 'HEAD').trim() }
}

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true })
  }
})

describe('added-line diff batch', () => {
  it('reports the lines each changed file added, from one patch', () => {
    const body = Array.from({ length: 20 }, (_, i) => `export const v${i} = ${i}\n`).join('')
    const { root, base } = repository({
      'src/a.ts': 'one\ntwo\nthree\n',
      'src/with space.ts': 'one\n',
      'src/é.ts': 'one\n',
      'src/old.ts': body
    })
    writeFileSync(path.join(root, 'src/a.ts'), 'one\nTWO\nthree\nfour\n')
    writeFileSync(path.join(root, 'src/with space.ts'), 'one\ntwo\n')
    writeFileSync(path.join(root, 'src/é.ts'), 'one\ntwo\n')
    renameSync(path.join(root, 'src/old.ts'), path.join(root, 'src/new.ts'))
    writeFileSync(path.join(root, 'src/new.ts'), `${body}export const added = 1\n`)
    git(root, 'add', '-A')

    const { rangesByFile } = collectAddedLineRanges(root, base)
    expect(Object.fromEntries(rangesByFile)).toEqual({
      'src/a.ts': [
        { start: 2, end: 2 },
        { start: 4, end: 4 }
      ],
      'src/new.ts': [{ start: 21, end: 21 }],
      'src/with space.ts': [{ start: 2, end: 2 }],
      'src/é.ts': [{ start: 2, end: 2 }]
    })
  })

  it('counts a file renamed in from outside the checked paths as entirely new', () => {
    const body = Array.from({ length: 20 }, (_, i) => `export const v${i} = ${i}\n`).join('')
    const { root, base } = repository({ 'cloud/moved.ts': body, 'notes.txt': `${body}// notes\n` })
    mkdirSync(path.join(root, 'src'))
    renameSync(path.join(root, 'cloud/moved.ts'), path.join(root, 'src/moved.ts'))
    renameSync(path.join(root, 'notes.txt'), path.join(root, 'src/notes.ts'))
    writeFileSync(path.join(root, 'src/notes.ts'), `${body}export const added = 1\n`)
    git(root, 'add', '-A')

    const { rangesByFile } = collectAddedLineRanges(root, base)
    expect(Object.fromEntries(rangesByFile)).toEqual({
      'src/moved.ts': [{ start: 1, end: 20 }],
      'src/notes.ts': [{ start: 1, end: 21 }]
    })
  })

  it('leaves a path git had to quote for the caller to diff on its own', () => {
    const { root, base } = repository({ 'src/é.ts': 'one\n', 'src/a.ts': 'one\n' })
    writeFileSync(path.join(root, 'src/é.ts'), 'two\n')
    writeFileSync(path.join(root, 'src/a.ts'), 'two\n')
    git(root, 'config', 'core.quotePath', 'true')
    expect([...readPatchByFile(root, base).keys()]).toEqual(['src/a.ts'])
  })

  it('does not mistake changed text for a file header', () => {
    const patch = [
      'diff --git a/a.md b/a.md',
      '--- a/a.md',
      '+++ b/a.md',
      '@@ -1 +1,2 @@',
      '-old',
      '+diff --git a/x b/x',
      '+one\rdiff --git a/y b/y',
      '+++ b/not-a-file',
      ''
    ].join('\n')
    expect([...splitPatchByFile(patch).keys()]).toEqual(['a.md'])
  })

  it('returns nothing when git cannot produce the patch', () => {
    const { root } = repository({ 'a.ts': 'one\n' })
    expect(readPatchByFile(root, 'no-such-revision').size).toBe(0)
  })
})

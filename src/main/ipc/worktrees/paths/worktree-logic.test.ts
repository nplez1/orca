import { posix } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  computeWorktreePath,
  ensurePathWithinWorkspace,
  getWorktreeCreationLayout,
  getWorktreeNameGitPlatform,
  getWorktreePathSettings,
  sanitizeWorktreeBranchName,
  sanitizeWorktreeName
} from './worktree-logic'
import { computeBranchName, computeValidatedBranchName } from '../creation/worktree-branch-name'
import { sanitizeWorktreeDisplayName } from '../creation/worktree-display-name'
import {
  areWorktreePathsEqual,
  isWorktreePathDescendant
} from '../../../git/worktrees/catalog/worktree-path-comparison'

describe('sanitizeWorktreeName', () => {
  it('keeps a .lock suffix, which only a ref rejects, not a directory', () => {
    // Branch construction rewrites this (see computeBranchName); the folder keeps the name.
    expect(sanitizeWorktreeName('foo.lock')).toBe('foo.lock')
    expect(sanitizeWorktreeName('add.FOO.LOCK')).toBe('add.FOO.LOCK')
  })

  it('preserves non-ASCII letters and numbers', () => {
    expect(sanitizeWorktreeName('中文')).toBe('中文')
    expect(sanitizeWorktreeName('日本語 テスト')).toBe('日本語-テスト')
    expect(sanitizeWorktreeName('café-déjà')).toBe('café-déjà')
    expect(sanitizeWorktreeName('Привет мир')).toBe('Привет-мир')
  })

  it('keeps vowel signs and viramas, which are combining marks, with their letters', () => {
    expect(sanitizeWorktreeName('हिन्दी परीक्षण')).toBe('हिन्दी-परीक्षण')
    expect(sanitizeWorktreeName('ที่นี่ ทดสอบ')).toBe('ที่นี่-ทดสอบ')
  })

  it('composes decomposed accents and split vowels instead of turning them into dashes', () => {
    expect(sanitizeWorktreeName('Rene\u0301e')).toBe('Ren\u00e9e')
    expect(sanitizeWorktreeName('Tie\u0302\u0301ng Vie\u0323\u0302t')).toBe('Ti\u1ebfng-Vi\u1ec7t')
    expect(sanitizeWorktreeName('\u0995\u09c7\u09be\u09a8')).toBe('\u0995\u09cb\u09a8')
  })

  it('turns an overlong mark run into a dash instead of composing it', () => {
    expect(sanitizeWorktreeName(`a${'\u0301'.repeat(100)}b`)).toBe('a-b')
  })

  it('prefixes Windows device names, which Git for Windows cannot create a folder or ref for', () => {
    expect(sanitizeWorktreeName('con', 'win32')).toBe('_con')
    expect(sanitizeWorktreeName('AUX', 'win32')).toBe('_AUX')
    expect(sanitizeWorktreeName('nul.txt', 'win32')).toBe('_nul.txt')
    expect(sanitizeWorktreeName('com0', 'win32')).toBe('com0')
    expect(sanitizeWorktreeName('console', 'win32')).toBe('console')
    expect(sanitizeWorktreeName('COM10', 'win32')).toBe('COM10')
    expect(sanitizeWorktreeBranchName('con', 'win32')).toBe('_con')
    expect(sanitizeWorktreeBranchName('aux/nul.txt', 'win32')).toBe('_aux/_nul.txt')
    expect(sanitizeWorktreeBranchName('fix/console', 'win32')).toBe('fix/console')
  })

  it('keeps Windows device names off Windows', () => {
    expect(sanitizeWorktreeName('con', 'linux')).toBe('con')
    expect(sanitizeWorktreeBranchName('aux/nul.txt', 'linux')).toBe('aux/nul.txt')
  })

  it('keeps Windows device names for WSL-backed repos on Windows', () => {
    const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    try {
      expect(getWorktreeNameGitPlatform('C:\\repo', {})).toBe('win32')
      expect(getWorktreeNameGitPlatform('C:\\repo', { wslDistro: 'Ubuntu' })).toBe('linux')
      expect(getWorktreeNameGitPlatform('\\\\wsl$\\Ubuntu\\home\\me\\repo', {})).toBe('linux')
      expect(getWorktreeNameGitPlatform('//wsl.localhost/Ubuntu/home/me/repo', {})).toBe('linux')
    } finally {
      platform.mockRestore()
    }
  })

  it('turns invisible marks into dashes as other separators', () => {
    expect(sanitizeWorktreeName('Fix\ufe0f login')).toBe('Fix-login')
    expect(sanitizeWorktreeName('a\u034fb')).toBe('a-b')
  })
})

describe('sanitizeWorktreeBranchName', () => {
  it('rewrites reserved .lock ref components, folding a preceding dash', () => {
    expect(sanitizeWorktreeBranchName('fix-.lock/item.lock.lock')).toBe('fix-lock/item.lock-lock')
  })
})

describe('sanitizeWorktreeDisplayName', () => {
  it('strips bidi override controls from external artifact titles', () => {
    expect(sanitizeWorktreeDisplayName('Review \u202eexe.txt')).toBe('Review exe.txt')
  })

  it('caps long external titles without splitting a trailing emoji', () => {
    expect(sanitizeWorktreeDisplayName(`${'a'.repeat(119)}😀 tail`)).toBe('a'.repeat(119))
  })
})

describe('ensurePathWithinWorkspace', () => {
  it('throws when path traverses outside workspace', () => {
    expect(() => ensurePathWithinWorkspace('/workspace/../outside', '/workspace')).toThrow(
      'Invalid worktree path'
    )
  })
})

describe('computeBranchName', () => {
  it('rewrites a .lock leaf, which git rejects in a ref', () => {
    expect(computeBranchName('foo.lock', { branchPrefix: 'none' }, null)).toBe('foo-lock')
    expect(computeBranchName('foo.lock', { branchPrefix: 'git-username' }, 'jdoe')).toBe(
      'jdoe/foo-lock'
    )
    // Any case: `foo.LOCK` collides with `foo`'s loose-ref lock file on a case-insensitive filesystem.
    expect(computeBranchName('foo.LOCK', { branchPrefix: 'none' }, null)).toBe('foo-lock')
    // A suffixed leaf does not end in .lock, so it needs no rewrite.
    expect(computeBranchName('foo.lock-2', { branchPrefix: 'none' }, null)).toBe('foo.lock-2')
  })
})

describe('computeValidatedBranchName', () => {
  it('rewrites a .lock leaf on the create path', () => {
    expect(computeValidatedBranchName('foo.lock', { branchPrefix: 'none' }, null)).toBe('foo-lock')
    expect(computeValidatedBranchName('foo.LOCK', { branchPrefix: 'none' }, null)).toBe('foo-lock')
    expect(
      computeValidatedBranchName(
        'foo.lock',
        { branchPrefix: 'custom', branchPrefixCustom: 'team' },
        null
      )
    ).toBe('team/foo-lock')
    expect(computeValidatedBranchName('foo.lock', { branchPrefix: 'git-username' }, 'jdoe')).toBe(
      'jdoe/foo-lock'
    )
  })

  it('rewrites a trailing .lock so git check-ref-format accepts the branch', () => {
    const none = { branchPrefix: 'none' } as const
    expect(computeValidatedBranchName(sanitizeWorktreeName('adopt mise.lock'), none, null)).toBe(
      'adopt-mise-lock'
    )
    expect(computeValidatedBranchName(sanitizeWorktreeName('mise.lock!'), none, null)).toBe(
      'mise-lock'
    )
    expect(computeValidatedBranchName('mise-.lock', none, null)).toBe('mise-lock')
    expect(computeValidatedBranchName('mise.lock.json', none, null)).toBe('mise.lock.json')
    expect(
      computeValidatedBranchName(
        'mise.lock',
        { branchPrefix: 'custom', branchPrefixCustom: 'team' },
        null
      )
    ).toBe('team/mise-lock')
  })
})

describe('computeWorktreePath', () => {
  it('scopes the same relative repo override to each repo root', () => {
    const settings = { nestWorkspaces: false, workspaceDir: '/global/workspaces' }
    const repoA = { path: '/projects/a/repo', worktreeBasePath: '../worktrees' }
    const repoB = { path: '/projects/b/repo', worktreeBasePath: '../worktrees' }

    expect(
      computeWorktreePath('feature', repoA.path, getWorktreePathSettings(repoA, settings))
    ).toBe(posix.resolve('/projects/a/worktrees/feature'))
    expect(
      computeWorktreePath('feature', repoB.path, getWorktreePathSettings(repoB, settings))
    ).toBe(posix.resolve('/projects/b/worktrees/feature'))
    expect(getWorktreeCreationLayout(repoA, settings)).toEqual({
      path: '../worktrees',
      nestWorkspaces: false,
      worktreeLayoutMode: 'flat'
    })
  })
})

describe('areWorktreePathsEqual', () => {
  it('keeps WSL-owned POSIX paths case-sensitive on Windows', () => {
    expect(areWorktreePathsEqual('/home/dev/Repo', '/home/dev/repo', 'win32')).toBe(false)
  })
})

describe('isWorktreePathDescendant', () => {
  it.each([
    ['/repo/wt/main', '/repo/wt', 'linux', true],
    ['/repo/wt', '/repo/wt', 'linux', false],
    ['/repo/wt-main', '/repo/wt', 'linux', false],
    ['/repo/WT/main', '/repo/wt', 'win32', false],
    ['/repo', '/', 'linux', true],
    ['/private/tmp/p/wt/main', '/tmp/p/wt', 'darwin', true],
    ['C:/Users/Dev/Project/wt/main', 'c:\\users\\dev\\project\\wt\\', 'win32', true],
    ['C:/Users/Dev/Project/wt-main', 'C:\\Users\\Dev\\Project\\wt', 'win32', false],
    ['C:/wt/main', 'C:\\', 'win32', true],
    ['D:\\wt\\main', 'C:\\', 'win32', false],
    ['//wsl.localhost/Ubuntu/home', '//wsl.localhost/ubuntu', 'win32', true],
    ['//wsl.localhost/Ubuntu/home/dev/wt/main', '\\\\wsl$\\ubuntu\\home\\dev\\wt', 'win32', true],
    [
      '//wsl.localhost/Ubuntu/home/dev/WT/main',
      '//wsl.localhost/Ubuntu/home/dev/wt',
      'win32',
      false
    ],
    ['/home/dev/wt/main', 'C:\\home\\dev\\wt', 'win32', false]
  ] as const)('%s inside %s on %s: %s', (child, parent, platform, expected) => {
    expect(isWorktreePathDescendant(child, parent, platform)).toBe(expected)
  })
})

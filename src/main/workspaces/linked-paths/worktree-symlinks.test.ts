import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  statSync,
  lstatSync,
  readFileSync,
  readlinkSync,
  chmodSync,
  readdirSync,
  rmSync,
  symlinkSync,
  existsSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { copyWorktreeIncludedFiles } from '../../runtime/workspaces/task-folder/task-folder-include-copy'
import {
  createWorktreeCopiedPaths,
  createWorktreeLinkedPaths,
  worktreeSymlinkTypeCandidates,
  createWorktreeSharedPaths,
  removeWorktreeSymlinks
} from './worktree-symlinks'

type WorktreeLinkedPathOptionsForTest = NonNullable<Parameters<typeof createWorktreeLinkedPaths>[3]>
type ApfsCloneDepsForTest = NonNullable<WorktreeLinkedPathOptionsForTest['apfsCloneDeps']>
const posixIt = process.platform === 'win32' ? it.skip : it

function createApfsCloneDeps(options: {
  uuid?: string
  onCp?: (args: readonly string[]) => void
  onDiskutil?: () => void
  diskutilError?: Error
}): ApfsCloneDepsForTest {
  const execFileAsync = vi.fn<ApfsCloneDepsForTest['execFileAsync']>(async (file, args) => {
    if (file === '/bin/df') {
      return {
        stdout: `Filesystem 512-blocks Used Available Capacity Mounted on
/dev/disk3s1 100 50 50 50% /
`,
        stderr: ''
      }
    }
    if (file === '/usr/sbin/diskutil') {
      if (options.diskutilError) {
        throw options.diskutilError
      }
      options.onDiskutil?.()
      return {
        stdout: `<plist><dict><key>FilesystemName</key><string>APFS</string></dict></plist>`,
        stderr: ''
      }
    }
    if (file === '/bin/cp') {
      options.onCp?.(args)
      return { stdout: '', stderr: '' }
    }
    throw new Error(`Unexpected execFile command: ${file}`)
  })
  return {
    execFileAsync,
    randomUUID: () => options.uuid ?? 'test'
  }
}

describe('createWorktreeSymlinks', () => {
  let root: string
  let primary: string
  let worktree: string
  let warn: ReturnType<typeof vi.spyOn>
  let error: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'orca-symlinks-'))
    primary = join(root, 'primary')
    worktree = join(root, 'worktree')
    mkdirSync(primary, { recursive: true })
    mkdirSync(worktree, { recursive: true })
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    error = vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    warn.mockRestore()
    error.mockRestore()
    rmSync(root, { recursive: true, force: true })
  })

  it('uses APFS clone-copy for configured paths on macOS', async () => {
    writeFileSync(join(primary, '.env'), 'SECRET=1\n')
    const cloneWorktreePath = vi.fn(async (_source: string, target: string) => {
      writeFileSync(target, 'SECRET=1\n')
    })

    await createWorktreeLinkedPaths(primary, worktree, ['.env'], {
      platform: 'darwin',
      cloneWorktreePath
    })

    expect(cloneWorktreePath).toHaveBeenCalledWith(
      join(primary, '.env'),
      expect.stringContaining(join(worktree, '.orca-worktree-stage-')),
      false
    )
    expect(lstatSync(join(worktree, '.env')).isSymbolicLink()).toBe(false)
    expect(statSync(join(worktree, '.env')).isFile()).toBe(true)
  })

  it('clones independent APFS paths concurrently on macOS', async () => {
    const paths = ['artifacts', 'dist', '.habitat_cache', '.polyget']
    for (const path of paths) {
      mkdirSync(join(primary, path), { recursive: true })
      writeFileSync(join(primary, path, 'marker'), `${path}\n`)
    }

    let activeClones = 0
    let maxActiveClones = 0
    const cloneWorktreePath = vi.fn(async (source: string, target: string) => {
      activeClones += 1
      maxActiveClones = Math.max(maxActiveClones, activeClones)
      // Why: hold each clone until a second one is in flight, so overlap is proven, not timed.
      await vi.waitFor(() => expect(maxActiveClones).toBeGreaterThan(1))
      mkdirSync(target)
      writeFileSync(join(target, 'marker'), readFileSync(join(source, 'marker')))
      activeClones -= 1
    })

    await createWorktreeLinkedPaths(primary, worktree, paths, {
      platform: 'darwin',
      cloneWorktreePath
    })

    expect(maxActiveClones).toBeGreaterThan(1)
    for (const path of paths) {
      expect(readFileSync(join(worktree, path, 'marker'), 'utf8')).toBe(`${path}\n`)
    }
  })

  it('keeps overlapping APFS paths sequential on macOS', async () => {
    mkdirSync(join(primary, 'dist', 'nested'), { recursive: true })
    writeFileSync(join(primary, 'dist', 'nested', 'marker'), 'nested\n')

    let activeClones = 0
    let maxActiveClones = 0
    const cloneWorktreePath = vi.fn(async (source: string, target: string) => {
      activeClones += 1
      maxActiveClones = Math.max(maxActiveClones, activeClones)
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 0))
      mkdirSync(target)
      if (source === join(primary, 'dist')) {
        mkdirSync(join(target, 'nested'))
        writeFileSync(join(target, 'nested', 'marker'), 'nested\n')
      } else {
        writeFileSync(join(target, 'marker'), 'nested\n')
      }
      activeClones -= 1
    })

    await createWorktreeLinkedPaths(primary, worktree, ['dist', 'dist/nested'], {
      platform: 'darwin',
      cloneWorktreePath
    })

    expect(cloneWorktreePath).toHaveBeenCalledOnce()
    expect(maxActiveClones).toBe(1)
    expect(readFileSync(join(worktree, 'dist', 'nested', 'marker'), 'utf8')).toBe('nested\n')
  })

  it('preserves a file target that appears while an APFS clone is staged', async () => {
    writeFileSync(join(primary, '.env'), 'SECRET=1\n')
    const target = join(worktree, '.env')
    const deps = createApfsCloneDeps({
      uuid: 'file-race',
      onCp: (args) => {
        const tempTarget = args.at(-1)
        if (!tempTarget) {
          throw new Error('Missing APFS clone temp target')
        }
        writeFileSync(tempTarget, 'SECRET=1\n')
        writeFileSync(target, 'RACE=1\n')
      }
    })

    await createWorktreeLinkedPaths(primary, worktree, ['.env'], {
      platform: 'darwin',
      apfsCloneDeps: deps
    })

    expect(readFileSync(target, 'utf8')).toBe('RACE=1\n')
    expect(existsSync(join(worktree, '.orca-apfs-clone-file-race'))).toBe(false)
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('Materialization target appeared before publish')
    )
    expect(error).not.toHaveBeenCalled()
  })

  it('reserves the final directory before copying, preserving a raced user directory', async () => {
    // The fork's staging pipeline lives in src/main/ipc/worktree-path-publisher.ts and
    // worktree-materialization-staging.ts; this module reserves the target directly.
    mkdirSync(join(primary, 'node_modules'))
    writeFileSync(join(primary, 'node_modules', 'primary-marker'), 'PRIMARY\n')
    const target = join(worktree, 'node_modules')
    let createdRacedTarget = false
    const deps = createApfsCloneDeps({
      onDiskutil: () => {
        if (!createdRacedTarget) {
          createdRacedTarget = true
          mkdirSync(target)
          writeFileSync(join(target, 'user-marker'), 'USER\n')
        }
      }
    })

    await createWorktreeLinkedPaths(primary, worktree, ['node_modules'], {
      platform: 'darwin',
      apfsCloneDeps: deps
    })

    expect(readFileSync(join(target, 'user-marker'), 'utf8')).toBe('USER\n')
    expect(existsSync(join(target, 'primary-marker'))).toBe(false)
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('Materialization target appeared before publish')
    )
    expect(error).not.toHaveBeenCalled()
  })

  posixIt('preserves the source directory mode after APFS clone-copy reserves it', async () => {
    const source = join(primary, 'node_modules')
    mkdirSync(source)
    chmodSync(source, 0o700)
    const target = join(worktree, 'node_modules')
    const deps = createApfsCloneDeps({
      onCp: (args) => {
        const stagedTarget = args.at(-1)
        if (!stagedTarget) {
          throw new Error('Missing APFS staging target')
        }
        writeFileSync(join(stagedTarget, 'marker'), 'CLONED\n')
      }
    })

    await createWorktreeLinkedPaths(primary, worktree, ['node_modules'], {
      platform: 'darwin',
      apfsCloneDeps: deps
    })

    expect(statSync(target).mode & 0o777).toBe(0o700)
    expect(readFileSync(join(target, 'marker'), 'utf8')).toBe('CLONED\n')
  })

  it('falls back to symlink when macOS clone-copy is unavailable', async () => {
    writeFileSync(join(primary, '.env'), 'SECRET=1\n')
    const cloneWorktreePath = vi.fn(async () => {
      throw new Error('clonefile unsupported')
    })

    await createWorktreeLinkedPaths(primary, worktree, ['.env'], {
      platform: 'darwin',
      cloneWorktreePath
    })

    expect(lstatSync(join(worktree, '.env')).isSymbolicLink()).toBe(true)
    expect(readlinkSync(join(worktree, '.env'))).toBe(join(primary, '.env'))
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('[worktree-symlinks] APFS clone-copy unavailable'),
      expect.any(Error)
    )
  })

  it('removes a partial APFS file clone before symlink fallback', async () => {
    writeFileSync(join(primary, '.env'), 'SECRET=1\n')
    const cloneWorktreePath = vi.fn(async (_source: string, target: string) => {
      writeFileSync(target, 'RACE=1\n')
      throw new Error('clonefile failed after target appeared')
    })

    await createWorktreeLinkedPaths(primary, worktree, ['.env'], {
      platform: 'darwin',
      cloneWorktreePath
    })

    expect(lstatSync(join(worktree, '.env')).isSymbolicLink()).toBe(true)
    expect(readFileSync(join(worktree, '.env'), 'utf8')).toBe('SECRET=1\n')
    expect(error).not.toHaveBeenCalled()
  })

  it('keeps symlink sources as symlinks instead of APFS clone-copying their targets', async () => {
    writeFileSync(join(primary, '.env.real'), 'SECRET=1\n')
    symlinkSync(join(primary, '.env.real'), join(primary, '.env'), 'file')
    const cloneWorktreePath = vi.fn(async () => {
      throw new Error('clone should not be called for symlink sources')
    })

    await createWorktreeLinkedPaths(primary, worktree, ['.env'], {
      platform: 'darwin',
      cloneWorktreePath
    })

    expect(cloneWorktreePath).not.toHaveBeenCalled()
    expect(lstatSync(join(worktree, '.env')).isSymbolicLink()).toBe(true)
    expect(readlinkSync(join(worktree, '.env'))).toBe(join(primary, '.env'))
  })
})

// Windows junctions avoid symlink privilege requirements but need symlink fallback for WSL UNC targets.
describe('worktreeSymlinkTypeCandidates', () => {
  it('tries a junction before a symlink for a directory on Windows', () => {
    expect(worktreeSymlinkTypeCandidates('win32', true)).toEqual(['junction', 'dir'])
  })

  it('keeps the symlink fallback so a UNC (WSL) target still works', () => {
    expect(worktreeSymlinkTypeCandidates('win32', true).at(-1)).toBe('dir')
  })

  it('never uses a junction for a file, which junctions cannot represent', () => {
    expect(worktreeSymlinkTypeCandidates('win32', false)).toEqual(['file'])
  })

  it('makes exactly one attempt off Windows, where the type is ignored', () => {
    expect(worktreeSymlinkTypeCandidates('darwin', true)).toEqual(['dir'])
    expect(worktreeSymlinkTypeCandidates('linux', true)).toEqual(['dir'])
    expect(worktreeSymlinkTypeCandidates('linux', false)).toEqual(['file'])
  })
})

describe('createWorktreeSharedPaths', () => {
  let root: string
  let primary: string
  let worktree: string
  let warn: ReturnType<typeof vi.spyOn>
  let error: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'orca-sharedpaths-'))
    primary = join(root, 'primary')
    worktree = join(root, 'worktree')
    mkdirSync(primary, { recursive: true })
    mkdirSync(worktree, { recursive: true })
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    error = vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    warn.mockRestore()
    error.mockRestore()
    rmSync(root, { recursive: true, force: true })
  })

  // Shared mode must link even on APFS so one dependency install serves every worktree.

  posixIt('shares one directory so worktree writes reach the primary checkout', async () => {
    mkdirSync(join(primary, 'node_modules'))

    await createWorktreeSharedPaths(primary, worktree, ['node_modules'], { platform: 'linux' })

    writeFileSync(join(worktree, 'node_modules', 'installed'), 'SHARED\n')
    expect(readFileSync(join(primary, 'node_modules', 'installed'), 'utf8')).toBe('SHARED\n')
  })
})

describe('createWorktreeCopiedPaths', () => {
  let root: string
  let primary: string
  let worktree: string
  let warn: ReturnType<typeof vi.spyOn>
  let error: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'orca-copiedpaths-'))
    primary = join(root, 'primary')
    worktree = join(root, 'worktree')
    mkdirSync(primary, { recursive: true })
    mkdirSync(worktree, { recursive: true })
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    error = vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    warn.mockRestore()
    error.mockRestore()
    rmSync(root, { recursive: true, force: true })
  })

  it('copies a file so worktree edits never leak back to the primary checkout', async () => {
    writeFileSync(join(primary, '.env'), 'SECRET=1\n')

    await createWorktreeCopiedPaths(primary, worktree, ['.env'], { platform: 'linux' })

    expect(lstatSync(join(worktree, '.env')).isSymbolicLink()).toBe(false)
    expect(readFileSync(join(worktree, '.env'), 'utf8')).toBe('SECRET=1\n')
    writeFileSync(join(worktree, '.env'), 'SECRET=2\n')
    expect(readFileSync(join(primary, '.env'), 'utf8')).toBe('SECRET=1\n')
  })

  posixIt('dereferences a symlinked file entry so edits do not leak to the primary', async () => {
    writeFileSync(join(primary, '.env.shared'), 'SECRET=1\n')
    symlinkSync(join(primary, '.env.shared'), join(primary, '.env'))

    await createWorktreeCopiedPaths(primary, worktree, ['.env'], { platform: 'linux' })

    expect(lstatSync(join(worktree, '.env')).isSymbolicLink()).toBe(false)
    writeFileSync(join(worktree, '.env'), 'SECRET=2\n')
    expect(readFileSync(join(primary, '.env.shared'), 'utf8')).toBe('SECRET=1\n')
  })

  posixIt('dereferences a symlinked directory entry into an independent copy', async () => {
    mkdirSync(join(primary, '.cache-real'))
    writeFileSync(join(primary, '.cache-real', 'f'), 'ORIG\n')
    symlinkSync(join(primary, '.cache-real'), join(primary, '.cache'), 'dir')

    await createWorktreeCopiedPaths(primary, worktree, ['.cache'], { platform: 'linux' })

    expect(lstatSync(join(worktree, '.cache')).isSymbolicLink()).toBe(false)
    writeFileSync(join(worktree, '.cache', 'f'), 'CHANGED\n')
    expect(readFileSync(join(primary, '.cache-real', 'f'), 'utf8')).toBe('ORIG\n')
  })

  it('preserves a pre-existing target in the worktree (no clobber)', async () => {
    writeFileSync(join(primary, '.env'), 'SECRET=1\n')
    writeFileSync(join(worktree, '.env'), 'MINE=1\n')

    await createWorktreeCopiedPaths(primary, worktree, ['.env'], { platform: 'linux' })

    expect(readFileSync(join(worktree, '.env'), 'utf8')).toBe('MINE=1\n')
  })

  it('keeps the copy budget for worktreeinclude-style copies', async () => {
    writeFileSync(join(primary, '.env'), 'SECRET=1\n')

    const skipped = await createWorktreeCopiedPaths(primary, worktree, ['.env'], {
      platform: 'linux',
      copyBudget: { maxBytes: 0, maxEntries: 100 }
    })

    expect(skipped).toEqual([{ path: '.env', reason: 'bytes' }])
    expect(existsSync(join(worktree, '.env'))).toBe(false)
  })

  it('rejects traversal and treats absolute paths as repo-relative', async () => {
    writeFileSync(join(root, 'outside.txt'), 'OUT=1')

    await createWorktreeCopiedPaths(primary, worktree, ['../outside.txt', '/etc/passwd'], {
      platform: 'linux'
    })

    expect(existsSync(join(worktree, 'outside.txt'))).toBe(false)
    expect(existsSync(join(worktree, 'etc'))).toBe(false)
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('falls back to a real copy, not a symlink, when macOS clone-copy is unavailable', async () => {
    writeFileSync(join(primary, '.env'), 'SECRET=1\n')
    const cloneWorktreePath = vi.fn(async () => {
      throw new Error('clonefile unsupported')
    })

    await createWorktreeCopiedPaths(primary, worktree, ['.env'], {
      platform: 'darwin',
      cloneWorktreePath
    })

    expect(lstatSync(join(worktree, '.env')).isSymbolicLink()).toBe(false)
    expect(readFileSync(join(worktree, '.env'), 'utf8')).toBe('SECRET=1\n')
  })

  it('retries the worktreeinclude copy after a partial APFS clone fails', async () => {
    mkdirSync(join(primary, '.vscode'))
    writeFileSync(join(primary, '.vscode', 'settings.json'), 'complete')
    const cloneWorktreePath = vi.fn(async (_source: string, target: string) => {
      mkdirSync(target)
      writeFileSync(join(target, 'partial'), 'partial')
      throw new Error('clonefile failed after partial directory copy')
    })

    await createWorktreeCopiedPaths(primary, worktree, ['.vscode'], {
      platform: 'darwin',
      cloneWorktreePath
    })

    expect(readFileSync(join(worktree, '.vscode', 'settings.json'), 'utf8')).toBe('complete')
    expect(existsSync(join(worktree, '.vscode', 'partial'))).toBe(false)
  })

  it('uses APFS clone-copy for configured paths on macOS', async () => {
    writeFileSync(join(primary, '.env'), 'SECRET=1\n')
    const cloneWorktreePath = vi.fn(async (_source: string, target: string) => {
      writeFileSync(target, 'CLONED=1\n')
    })

    await createWorktreeCopiedPaths(primary, worktree, ['.env'], {
      platform: 'darwin',
      cloneWorktreePath
    })

    expect(cloneWorktreePath).toHaveBeenCalledWith(
      join(primary, '.env'),
      expect.stringContaining(join(worktree, '.orca-worktree-stage-')),
      false
    )
    expect(readFileSync(join(worktree, '.env'), 'utf8')).toBe('CLONED=1\n')
  })

  it('probes each APFS volume once regardless of how many paths are copied', async () => {
    for (const name of ['.env', '.env.local', 'config.json', 'secrets.json']) {
      writeFileSync(join(primary, name), `${name}\n`)
    }
    const deps = createApfsCloneDeps({ onCp: () => {} })

    await createWorktreeCopiedPaths(
      primary,
      worktree,
      ['.env', '.env.local', 'config.json', 'secrets.json'],
      { platform: 'darwin', apfsCloneDeps: deps }
    )

    const execFileAsyncMock = vi.mocked(deps.execFileAsync)
    const dfCalls = execFileAsyncMock.mock.calls.filter(([file]) => file === '/bin/df').length
    const diskutilCalls = execFileAsyncMock.mock.calls.filter(
      ([file]) => file === '/usr/sbin/diskutil'
    ).length
    // Probe once per source/target volume, rather than once per copied path.
    expect(dfCalls).toBeLessThanOrEqual(2)
    expect(diskutilCalls).toBeLessThanOrEqual(2)
    expect(execFileAsyncMock.mock.calls.filter(([file]) => file === '/bin/cp')).toHaveLength(4)
  })
})

describe('removeWorktreeSymlinks', () => {
  let root: string
  let primary: string
  let worktree: string
  let error: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'orca-unlink-'))
    primary = join(root, 'primary')
    worktree = join(root, 'worktree')
    mkdirSync(primary, { recursive: true })
    mkdirSync(worktree, { recursive: true })
    error = vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    error.mockRestore()
    rmSync(root, { recursive: true, force: true })
  })

  it('unlinks a configured directory link while preserving its target and regular files', async () => {
    mkdirSync(join(primary, 'node_modules'))
    symlinkSync(join(primary, 'node_modules'), join(worktree, 'node_modules'), 'junction')
    writeFileSync(join(worktree, 'notes.txt'), 'local notes\n')

    await removeWorktreeSymlinks(worktree, ['node_modules', 'notes.txt'])

    expect(existsSync(join(worktree, 'node_modules'))).toBe(false)
    expect(statSync(join(primary, 'node_modules')).isDirectory()).toBe(true)
    expect(readFileSync(join(worktree, 'notes.txt'), 'utf8')).toBe('local notes\n')
  })

  // File symlinks need elevation or Developer Mode on Windows.
  posixIt('unlinks a configured file symlink while preserving its target', async () => {
    writeFileSync(join(primary, '.env'), 'SECRET=1\n')
    symlinkSync(join(primary, '.env'), join(worktree, '.env'), 'file')

    await removeWorktreeSymlinks(worktree, ['.env'])

    expect(existsSync(join(worktree, '.env'))).toBe(false)
    expect(statSync(join(primary, '.env')).isFile()).toBe(true)
  })

  it('rejects unsafe paths without touching the filesystem', async () => {
    writeFileSync(join(root, 'outside-file'), 'DO_NOT_DELETE')
    await removeWorktreeSymlinks(worktree, ['../outside-file'])
    expect(existsSync(join(root, 'outside-file'))).toBe(true)
  })

  it('blocks writes, mkdir, and unlinks through symlinked parent folders pointing outside the worktree', async () => {
    const outside = join(root, 'outside')
    const linkType = process.platform === 'win32' ? 'junction' : 'dir'
    mkdirSync(join(primary, 'config', 'deep'), { recursive: true })
    mkdirSync(outside, { recursive: true })
    writeFileSync(join(primary, 'config', '.env'), 'SECRET=1\n')
    writeFileSync(join(primary, 'config', 'deep', '.env'), 'SECRET=2\n')
    symlinkSync(outside, join(worktree, 'config'), linkType)

    await createWorktreeCopiedPaths(primary, worktree, ['config/.env', 'config/deep/.env'])
    await createWorktreeLinkedPaths(primary, worktree, ['config/.env', 'config/deep/.env'])
    await createWorktreeSharedPaths(primary, worktree, ['config/deep'])
    expect(
      await copyWorktreeIncludedFiles(primary, worktree, ['config/.env', 'config/deep/.env'])
    ).toEqual([])
    expect(readdirSync(outside)).toEqual([])

    symlinkSync(primary, join(outside, 'keep-link'), linkType)
    await removeWorktreeSymlinks(worktree, ['config/keep-link'])
    expect(readdirSync(outside)).toEqual(['keep-link'])
  })

  it('allows symlinked parent folders that stay inside the worktree and skips dangling parents', async () => {
    const linkType = process.platform === 'win32' ? 'junction' : 'dir'
    mkdirSync(join(primary, 'config', 'deep'), { recursive: true })
    mkdirSync(join(worktree, 'real'), { recursive: true })
    writeFileSync(join(primary, 'config', '.env'), 'INSIDE=1\n')
    writeFileSync(join(primary, 'config', 'deep', '.env'), 'INSIDE=2\n')
    symlinkSync(join(worktree, 'real'), join(worktree, 'config'), linkType)

    await createWorktreeCopiedPaths(primary, worktree, ['config/.env'])
    expect(readFileSync(join(worktree, 'real', '.env'), 'utf8')).toBe('INSIDE=1\n')
    expect(await copyWorktreeIncludedFiles(primary, worktree, ['config/deep/.env'])).toEqual([
      'config/deep/.env'
    ])
    expect(readFileSync(join(worktree, 'real', 'deep', '.env'), 'utf8')).toBe('INSIDE=2\n')

    symlinkSync(join(root, 'does-not-exist'), join(worktree, 'dangling'), linkType)
    mkdirSync(join(primary, 'dangling'), { recursive: true })
    writeFileSync(join(primary, 'dangling', '.env'), 'SKIP=1\n')
    expect(await copyWorktreeIncludedFiles(primary, worktree, ['dangling/.env'])).toEqual([])
  })
})

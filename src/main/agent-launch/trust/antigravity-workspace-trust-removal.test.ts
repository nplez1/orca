/**
 * A commented Antigravity settings.json is trusted as JSONC, so its removal must read it as JSONC
 * too, or the entry outlives the worktree and the cleanup retries forever (#165).
 */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parseJsonWithoutByteOrderMark } from '#shared/text/byte-order-mark'
import { createAgentTrustOwnershipLedger } from './agent-trust-ownership-ledger'
import { markAntigravityWorkspaceTrusted } from './agent-trust-presets'
import { removeOrcaCreatedAntigravityTrust } from './antigravity-workspace-trust-removal'

const ledger: { path: string } = vi.hoisted(() => ({ path: '' }))
const tempDirs: string[] = []

vi.mock('./antigravity-workspace-trust-ownership', () => ({
  recordOrcaCreatedAntigravityTrust: (settingsPath: string, workspacePath: string, entry: string) =>
    createAgentTrustOwnershipLedger(
      () => ledger.path,
      (projectPath) => resolve(projectPath)
    ).record(settingsPath, workspacePath, entry)
}))

const SETTINGS = `// agy settings
{
  "model": "x", // pinned
  "trustedWorkspaces": [
    "/users/own"
  ]
}
`

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('removeOrcaCreatedAntigravityTrust', () => {
  let root: string
  let home: string
  let workspace: string
  let settingsPath: string

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'orca-agy-trust-')))
    home = join(root, 'home')
    workspace = join(root, 'worktree')
    ledger.path = join(root, 'ledger.json')
    mkdirSync(join(home, '.gemini', 'antigravity-cli'), { recursive: true })
    mkdirSync(workspace)
    settingsPath = join(home, '.gemini', 'antigravity-cli', 'settings.json')
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('removes the entry Orca added to a commented config and keeps the rest', async () => {
    writeFileSync(settingsPath, SETTINGS)
    await markAntigravityWorkspaceTrusted(workspace, home)
    expect(readFileSync(settingsPath, 'utf-8')).toContain(`"${workspace}"`)

    removeOrcaCreatedAntigravityTrust(ledger.path, workspace, settingsPath)

    expect(readFileSync(settingsPath, 'utf-8')).toBe(SETTINGS)
    expect(
      createAgentTrustOwnershipLedger(
        () => ledger.path,
        (projectPath) => resolve(projectPath)
      ).listConfigFiles(workspace)
    ).toEqual([])
  })

  it.each([
    [
      'the last item of an inline array',
      '{"trustedWorkspaces": ["/a", "WS"]}',
      '{"trustedWorkspaces": ["/a"]}'
    ],
    [
      'the first item of an inline array',
      '{"trustedWorkspaces":["WS","/a"]}',
      '{"trustedWorkspaces":["/a"]}'
    ],
    [
      'the only item of a minified file',
      '{"m":1,"trustedWorkspaces":["WS"]}',
      '{"m":1,"trustedWorkspaces":[]}'
    ],
    [
      'the item after a commented neighbour',
      '{\n  "trustedWorkspaces": [\n    "/a", // mine\n    "WS"\n  ]\n}\n',
      '{\n  "trustedWorkspaces": [\n    "/a" // mine\n  ]\n}\n'
    ],
    [
      'a middle item after a commented neighbour',
      '{"trustedWorkspaces": [\n  "/a", // mine\n  "WS",\n  "/b"\n]}',
      '{"trustedWorkspaces": [\n  "/a", // mine\n  "/b"\n]}'
    ],
    [
      'the first item and keeps comments before the second',
      '{"trustedWorkspaces": [\n  "WS",\n  // keep\n  "/b"\n]}',
      '{"trustedWorkspaces": [\n  // keep\n  "/b"\n]}'
    ],
    [
      'the array a duplicate key resolves to',
      '{"trustedWorkspaces":["WS"],"trustedWorkspaces":["/a","WS"]}',
      '{"trustedWorkspaces":["WS"],"trustedWorkspaces":["/a"]}'
    ]
  ])('removes %s', (_name, before, after) => {
    writeFileSync(settingsPath, before.replaceAll('WS', workspace))
    createAgentTrustOwnershipLedger(
      () => ledger.path,
      (projectPath) => resolve(projectPath)
    ).record(settingsPath, workspace, workspace)

    removeOrcaCreatedAntigravityTrust(ledger.path, workspace, settingsPath)

    expect(readFileSync(settingsPath, 'utf-8')).toBe(after.replaceAll('WS', workspace))
  })

  it('removes the entry from a settings.json that starts with a UTF-8 BOM', () => {
    const dir = mkdtempSync(join(tmpdir(), 'orca-antigravity-trust-removal-'))
    tempDirs.push(dir)
    const settingsPath = join(dir, 'settings.json')
    const ledgerPath = join(dir, 'ledger.json')
    const workspace = resolve(dir, 'workspace')
    const settings = { trustedWorkspaces: ['/user/kept', workspace], otherKey: 1 }
    writeFileSync(settingsPath, `\uFEFF${JSON.stringify(settings)}`)
    createAgentTrustOwnershipLedger(
      () => ledgerPath,
      (projectPath) => resolve(projectPath)
    ).record(settingsPath, workspace, workspace)

    removeOrcaCreatedAntigravityTrust(ledgerPath, workspace, settingsPath)

    expect(parseJsonWithoutByteOrderMark(readFileSync(settingsPath, 'utf-8'))).toEqual({
      trustedWorkspaces: ['/user/kept'],
      otherKey: 1
    })
  })
})

import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

const { collectPackagedRuntimePackages, packagedRuntimeClosureResources } = createRequire(
  import.meta.url
)('../../../packaged-runtime-node-modules.cjs')

/** A package whose `dependencies` are what the plan walks; nothing else on disk is read. */
function writePackage(dir, name, dependencies = []) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({
      name,
      version: '1.0.0',
      dependencies: Object.fromEntries(dependencies.map((dependency) => [dependency, '1.0.0']))
    })
  )
  return dir
}

const slashed = (path) => path.split(sep).join('/')

describe('collectPackagedRuntimePackages', () => {
  let fixtureDir

  afterEach(() => {
    rmSync(fixtureDir, { recursive: true, force: true })
  })

  it('places a second version of a dependency under every dependent that resolves to it', () => {
    fixtureDir = realpathSync(mkdtempSync(join(tmpdir(), 'orca-runtime-plan-')))
    const nodeModules = join(fixtureDir, 'node_modules')
    writePackage(join(nodeModules, 'entities'), 'entities')
    for (const parent of ['htmlparser2', 'parse5']) {
      writePackage(join(nodeModules, parent), parent, ['entities'])
      writePackage(join(nodeModules, parent, 'node_modules', 'entities'), 'entities')
    }

    const plan = collectPackagedRuntimePackages(
      'linux',
      ['entities', 'htmlparser2', 'parse5'],
      fixtureDir
    )
    const destinations = plan.map(([destination]) => slashed(destination))
    expect(destinations).toEqual([
      'entities',
      'htmlparser2',
      'htmlparser2/node_modules/entities',
      'parse5',
      'parse5/node_modules/entities'
    ])

    // Each nested slot holds the version that dependent resolves to, never the flat copy.
    const placed = new Map(
      plan.map(([destination, info]) => [slashed(destination), info.packageDir])
    )
    expect(placed.get('entities')).toBe(realpathSync(join(nodeModules, 'entities')))
    for (const parent of ['htmlparser2', 'parse5']) {
      expect(placed.get(`${parent}/node_modules/entities`)).toBe(
        realpathSync(join(nodeModules, parent, 'node_modules', 'entities'))
      )
    }

    // The orcad staging maps the same plan, so a nested version ships under its dependent too.
    const staged = packagedRuntimeClosureResources(
      ['entities', 'htmlparser2', 'parse5'],
      'linux',
      fixtureDir
    )
    expect(staged.map((entry) => slashed(entry.to))).toEqual(
      destinations.map((destination) => `node_modules/${destination}`)
    )
  })

  // A cycle between two conflicting versions is what a symlinked store layout can look like; a copy-based
  // fixture cannot express it, because the recursion only closes through the same package directory.
  const onSymlinks = process.platform === 'win32' ? it.skip : it

  onSymlinks('terminates a dependency cycle between two conflicting versions', () => {
    fixtureDir = realpathSync(mkdtempSync(join(tmpdir(), 'orca-runtime-cycle-')))
    const nodeModules = join(fixtureDir, 'node_modules')
    const packages = join(fixtureDir, 'packages')
    writePackage(join(packages, 'host'), 'host', ['a'])
    const a1 = writePackage(join(packages, 'a1'), 'a', ['b'])
    const b1 = writePackage(join(packages, 'b1'), 'b', ['a'])
    const a2 = writePackage(join(packages, 'a2'), 'a', ['b'])
    const b2 = writePackage(join(packages, 'b2'), 'b', ['a'])
    mkdirSync(nodeModules, { recursive: true })
    symlinkSync(join(packages, 'host'), join(nodeModules, 'host'))
    const link = (from, name, to) => {
      mkdirSync(join(from, 'node_modules'), { recursive: true })
      symlinkSync(to, join(from, 'node_modules', name))
    }
    link(join(packages, 'host'), 'a', a1)
    link(a1, 'b', b1)
    link(b1, 'a', a2)
    link(a2, 'b', b2)
    link(b2, 'a', a2)

    const plan = collectPackagedRuntimePackages('linux', ['host'], fixtureDir)
    expect(plan.map(([destination]) => slashed(destination))).toEqual([
      'a',
      'b',
      'b/node_modules/a',
      'b/node_modules/a/node_modules/b',
      'host'
    ])
    // The cycle closes on the copy the chain already carries: no second `a2` slot under `b2`.
    const placed = new Map(
      plan.map(([destination, info]) => [slashed(destination), info.packageDir])
    )
    expect(placed.get('b/node_modules/a')).toBe(a2)
    expect(placed.get('a')).toBe(a1)
    expect(plan.filter(([, info]) => info.packageDir === a2)).toHaveLength(1)
  })
})

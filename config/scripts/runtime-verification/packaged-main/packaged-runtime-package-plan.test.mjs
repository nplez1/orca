import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

const { collectPackagedRuntimePackages, packagedRuntimeClosureResources } = createRequire(
  import.meta.url
)('../../../packaged-runtime-node-modules.cjs')

/** A package whose `dependencies` are what the plan walks; nothing else on disk is read. */
function writePackage(dir, name, dependencies = []) {
  mkdirSync(dir, { recursive: true })
  const version = '1.0.0'
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({
      name,
      version,
      main: 'index.js',
      dependencies: Object.fromEntries(dependencies.map((dependency) => [dependency, version]))
    })
  )
  // Resolution is the check, so every package needs an entry point Node can find.
  writeFileSync(join(dir, 'index.js'), `module.exports = ${JSON.stringify({ name, version })}\n`)
  return dir
}

const slashed = (path) => path.split(sep).join('/')

/**
 * Stages the plan the way orcad does and asks Node to resolve every dependency from where the plan put
 * its dependent: the one check a placement bug cannot pass, because the resolver is Node's own. Returns
 * the edges that do not resolve to the version the dependent was built against.
 */
function stagedResolutionFailures(roots, fixtureDir) {
  const path = realpathSync(mkdtempSync(join(tmpdir(), 'orca-staged-closure-')))
  try {
    return resolutionFailures(roots, fixtureDir, path)
  } finally {
    rmSync(path, { recursive: true, force: true })
  }
}

function resolutionFailures(roots, fixtureDir, path) {
  const plan = packagedRuntimeClosureResources(roots, 'linux', fixtureDir)
  for (const entry of plan) {
    cpSync(entry.from, join(path, entry.to), { recursive: true, dereference: true })
  }
  const failures = []
  const versionAt = (packageJsonPath) => JSON.parse(readFileSync(packageJsonPath, 'utf8')).version
  for (const entry of plan) {
    const staged = createRequire(join(path, entry.to, 'package.json'))
    const source = createRequire(join(entry.from, 'package.json'))
    const manifest = JSON.parse(readFileSync(join(path, entry.to, 'package.json'), 'utf8'))
    for (const dependency of Object.keys(manifest.dependencies ?? {})) {
      let shipped
      let wanted
      try {
        shipped = versionAt(staged.resolve(`${dependency}/package.json`))
      } catch (error) {
        failures.push(`${entry.to} -> ${dependency}: ${error.code}`)
        continue
      }
      try {
        wanted = versionAt(source.resolve(`${dependency}/package.json`))
      } catch (error) {
        failures.push(`${entry.to} -> ${dependency}: source ${error.code}`)
        continue
      }
      if (shipped !== wanted) {
        failures.push(`${entry.to} -> ${dependency}: ships ${shipped}, not ${wanted}`)
      }
    }
  }
  return failures
}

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

describe('a cycle the flat copy cannot serve', () => {
  let fixtureDir

  afterEach(() => {
    rmSync(fixtureDir, { recursive: true, force: true })
  })

  it('nests the chain’s copy under a dependent the flat copy would satisfy', () => {
    // fixture-c is first seen under the nested a2, so it is placed beside the flat copy — where the only
    // `fixture-a` reachable is a1, the version it was not built against.
    fixtureDir = realpathSync(mkdtempSync(join(tmpdir(), 'orca-runtime-back-edge-')))
    const nodeModules = join(fixtureDir, 'node_modules')
    const roots = ['fixture-p']
    writePackage(join(nodeModules, 'fixture-p'), 'fixture-p', ['fixture-a', 'fixture-n'])
    writePackage(join(nodeModules, 'fixture-a'), 'fixture-a')
    writePackage(join(nodeModules, 'fixture-n'), 'fixture-n', ['fixture-a'])
    const a2 = writePackage(
      join(nodeModules, 'fixture-n', 'node_modules', 'fixture-a'),
      'fixture-a',
      ['fixture-c']
    )
    writePackage(
      join(nodeModules, 'fixture-n', 'node_modules', 'fixture-a', 'node_modules', 'fixture-c'),
      'fixture-c',
      ['fixture-a']
    )

    const plan = collectPackagedRuntimePackages('linux', roots, fixtureDir)
    const placed = new Map(
      plan.map(([destination, info]) => [slashed(destination), info.packageDir])
    )
    expect(placed.get('fixture-a')).toBe(realpathSync(join(nodeModules, 'fixture-a')))
    expect(placed.get('fixture-n/node_modules/fixture-a')).toBe(a2)
    // The chain copy is unreachable from where fixture-c landed, so it goes under it rather than
    // letting the back-edge pick up the flat a1.
    expect(placed.get('fixture-c/node_modules/fixture-a')).toBe(a2)
    expect(stagedResolutionFailures(roots, fixtureDir)).toEqual([])
  })

  it('resolves a dependent that a parent shadows, from the copy that parent resolves', () => {
    // fixture-mid2 is nested under a2, so its back-edge to `fixture-a` climbs to its parent's nested copy
    // rather than the flat a1, and must not be given a copy of its own.
    fixtureDir = realpathSync(mkdtempSync(join(tmpdir(), 'orca-runtime-shadow-')))
    const nodeModules = join(fixtureDir, 'node_modules')
    const roots = ['fixture-a', 'fixture-mid', 'fixture-n']
    writePackage(join(nodeModules, 'fixture-a'), 'fixture-a')
    writePackage(join(nodeModules, 'fixture-mid'), 'fixture-mid', ['fixture-a'])
    writePackage(join(nodeModules, 'fixture-n'), 'fixture-n', ['fixture-a'])
    const a2 = writePackage(
      join(nodeModules, 'fixture-n', 'node_modules', 'fixture-a'),
      'fixture-a',
      ['fixture-mid']
    )
    const mid2 = writePackage(
      join(nodeModules, 'fixture-n', 'node_modules', 'fixture-a', 'node_modules', 'fixture-mid'),
      'fixture-mid',
      ['fixture-a']
    )

    const plan = collectPackagedRuntimePackages('linux', roots, fixtureDir)
    const placed = new Map(
      plan.map(([destination, info]) => [slashed(destination), info.packageDir])
    )
    expect(placed.get('fixture-n/node_modules/fixture-a')).toBe(a2)
    expect(placed.get('fixture-n/node_modules/fixture-a/node_modules/fixture-mid')).toBe(mid2)
    // Its own parent carries the copy it resolves, so no third `fixture-a` is placed under it.
    expect(
      placed.get('fixture-n/node_modules/fixture-a/node_modules/fixture-mid/node_modules/fixture-a')
    ).toBeUndefined()
    expect(stagedResolutionFailures(roots, fixtureDir)).toEqual([])
  })
})

describe('a staged orcad closure', () => {
  const projectDir = join(import.meta.dirname, '../../../..')
  const slotDir = join(projectDir, 'out', 'orcad')
  // A local build is the only place a staged closure exists; CI builds no slot.
  const onBuiltSlot = existsSync(join(slotDir, 'node_modules', 'spectrum-ts')) ? it : it.skip

  /** Node's own rule: every ancestor's node_modules, nearest first. */
  const resolves = (dir, dependency) => {
    let at = dir
    for (;;) {
      if (existsSync(join(at, 'node_modules', ...dependency.split('/'), 'package.json'))) {
        return true
      }
      if (at === dirname(at)) {
        return false
      }
      at = dirname(at)
    }
  }

  const packageManifests = (dir) => {
    const found = []
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) {
        continue
      }
      const path = join(dir, entry.name)
      if (existsSync(join(path, 'package.json'))) {
        found.push(path)
      }
      found.push(...packageManifests(path))
    }
    return found
  }

  onBuiltSlot('resolves every dependency from where the build placed it', () => {
    const failures = []
    for (const dir of packageManifests(join(slotDir, 'node_modules'))) {
      const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
      for (const dependency of Object.keys(manifest.dependencies ?? {})) {
        if (!resolves(dir, dependency)) {
          failures.push(`${slashed(dir.slice(slotDir.length + 1))} -> ${dependency}`)
        }
      }
    }
    expect(failures).toEqual([])
  })
})

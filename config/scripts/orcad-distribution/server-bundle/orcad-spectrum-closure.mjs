// orcad marks spectrum-ts external, so the copy the desktop package makes has to exist here too.
import { cpSync, existsSync, readdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, isAbsolute, relative } from 'node:path'
import { ORCAD_SPECTRUM_CLOSURE_MANIFEST } from '../../../../src/shared/remote-runtime/orcad-distribution/orcad-artifacts.ts'

const {
  packagedRuntimeClosureResources,
  prunePackagedRuntimeTypeAndSourceMapArtifacts,
  prunePackagedZodSources
} = createRequire(import.meta.url)('../../../packaged-runtime-node-modules.cjs')

/** Every file the staged trees still hold, relative to the output, in the shape a slot's manifest wants.
 *  A root nested inside another root is already in that walk, so the set is what makes the list unique. */
function stagedFiles(outputDir, roots) {
  const files = new Set()
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      // Why skip dot entries: they are metadata (.gitkeep, .npmignore) or absolute-path shims (.bin),
      // and the packaged copy drops them, so listing them both breaks afterPack and salts the hash.
      if (entry.name.startsWith('.')) {
        continue
      }
      const path = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(path)
      } else if (entry.isFile()) {
        files.add(relative(outputDir, path).split('\\').join('/'))
      }
    }
  }
  for (const root of roots) {
    const dir = join(outputDir, root.to)
    if (existsSync(dir)) {
      walk(dir)
    }
  }
  return [...files].sort()
}

export function stageOrcadSpectrumClosure(
  root,
  outputDir,
  electronPlatformName = process.platform
) {
  const closure = packagedRuntimeClosureResources(['spectrum-ts'], electronPlatformName)
  for (const entry of closure) {
    const from = isAbsolute(entry.from) ? entry.from : join(root, entry.from)
    if (!existsSync(from)) {
      throw new Error(`orcad: ${entry.to} is not installed at ${from}`)
    }
    cpSync(from, join(outputDir, entry.to), { recursive: true, dereference: true, force: true })
  }
  prunePackagedRuntimeTypeAndSourceMapArtifacts(outputDir)
  prunePackagedZodSources(outputDir)
  // Written after the pruning, so the list is what actually ships. The manifest itself is an artifact,
  // and every consumer reads its file list from here rather than guessing at a dependency closure.
  writeFileSync(
    join(outputDir, ...ORCAD_SPECTRUM_CLOSURE_MANIFEST.split('/')),
    `${JSON.stringify({ files: stagedFiles(outputDir, closure) }, null, 2)}\n`
  )
}

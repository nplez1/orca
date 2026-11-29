// orcad marks spectrum-ts external, so the copy the desktop package makes has to exist here too.
import { cpSync, existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, isAbsolute } from 'node:path'

const {
  packagedRuntimeClosureResources,
  prunePackagedRuntimeTypeAndSourceMapArtifacts,
  prunePackagedZodSources
} = createRequire(import.meta.url)('../../../packaged-runtime-node-modules.cjs')

export function stageOrcadSpectrumClosure(
  root,
  outputDir,
  electronPlatformName = process.platform
) {
  for (const entry of packagedRuntimeClosureResources(['spectrum-ts'], electronPlatformName)) {
    const from = isAbsolute(entry.from) ? entry.from : join(root, entry.from)
    if (!existsSync(from)) {
      throw new Error(`orcad: ${entry.to} is not installed at ${from}`)
    }
    cpSync(from, join(outputDir, entry.to), { recursive: true, dereference: true, force: true })
  }
  prunePackagedRuntimeTypeAndSourceMapArtifacts(outputDir)
  prunePackagedZodSources(outputDir)
}

// Build tooling only: the same manifest read without a promise, for the scripts that are synchronous.
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const artifacts = require('../../../../src/shared/remote-runtime/orcad-distribution/orcad-artifacts.ts')

function readOrcadSpectrumClosureFilenames(directory) {
  const path = join(directory, ...artifacts.ORCAD_SPECTRUM_CLOSURE_MANIFEST.split('/'))
  return artifacts.orcadSpectrumClosureFilenames(readFileSync(path, 'utf8'))
}

module.exports = { readOrcadSpectrumClosureFilenames }

import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import process from 'node:process'
import { isVendoredSource } from '../repository-layout/vendored-source.mjs'

export const AST_GREP_CONFIG = 'config/sgconfig.yml'
export const AST_GREP_SCAN_PATHS = ['src', 'config', 'tests', 'mobile']

// Resolve the platform binary here: Windows .cmd shims need a shell, and temporary scan roots lack dependencies.
export function resolveAstGrepBinary() {
  const binary = createRequire(new URL('../../ast-grep-scan.mjs', import.meta.url))(
    '@ast-grep/cli/postinstall.js'
  ).resolveBinaryPath()
  if (!binary) {
    throw new Error('No @ast-grep/cli binary for this platform; run pnpm install.')
  }
  return binary
}

/** Runs `ast-grep scan` and returns its JSON matches; exit status 1 only means error findings. */
export function scanAstGrep(
  root,
  { filter, paths = AST_GREP_SCAN_PATHS, globs = [], threads } = {}
) {
  const args = ['scan', '--config', AST_GREP_CONFIG, '--json=stream', '--color', 'never']
  if (filter) {
    args.push('--filter', filter)
  }
  for (const glob of globs) {
    args.push('--globs', glob)
  }
  if (threads) {
    args.push('--threads', String(threads))
  }
  const matches = []
  // Why chunked: a sync-sized file list (~29k paths) exceeds the OS argv limit (E2BIG).
  for (const chunk of chunkPathsForSpawn(paths)) {
    const result = spawnSync(resolveAstGrepBinary(), [...args, '--', ...chunk], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
      windowsHide: true
    })
    if (result.error) {
      throw result.error
    }
    if (result.status !== 0 && result.status !== 1) {
      process.stderr.write(result.stderr)
      throw new Error(`ast-grep scan failed with exit code ${result.status}.`)
    }
    matches.push(
      ...result.stdout
        .split('\n')
        .filter((line) => line.trim())
        .map((line) => JSON.parse(line))
        .filter((match) => !isVendoredSource(match.file))
    )
  }
  return matches
}

function chunkPathsForSpawn(paths, maxChars = 96_000) {
  const chunks = []
  let current = []
  let chars = 0
  for (const entry of paths) {
    if (current.length > 0 && chars + entry.length + 1 > maxChars) {
      chunks.push(current)
      current = []
      chars = 0
    }
    current.push(entry)
    chars += entry.length + 1
  }
  if (current.length > 0) {
    chunks.push(current)
  }
  return chunks
}

/** `hint` rules gate added lines and nothing else; `info` flaky-test rules are owned by their ratchet. */
export function scanAddedLineRules(root, paths) {
  return scanAstGrep(root, { paths }).filter((match) => match.severity !== 'info')
}

/** Per-language twins share one rule id with a `-tsx` suffix; report them as one rule. */
export function baseRuleId(ruleId) {
  return ruleId.replace(/-tsx$/, '')
}

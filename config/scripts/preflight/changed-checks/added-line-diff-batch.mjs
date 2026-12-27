import { execFileSync } from 'node:child_process'

// The patch for a sync of tens of thousands of files is tens of megabytes; past this, callers diff per file.
const MAX_PATCH_BYTES = 400 * 1024 * 1024

/**
 * Split one `git diff --unified=0` patch into its per-file sections, keyed by the new path.
 *
 * Git prefixes every line of file content, so `diff --git ` right after a newline is always a new file.
 * Two kinds of file are left out, for the caller to diff alone: a path git had to quote, and a rename
 * absent from `renamedSources`. The gate treats that second kind as entirely new, because its old path
 * was outside what the gate checks, and this patch would show only the lines the rename changed.
 */
export function splitPatchByFile(patch, renamedSources = new Map()) {
  const sections = new Map()
  for (const section of patch.split(/\n(?=diff --git )/)) {
    const bodyStart = section.search(/^@@ /m)
    const header = bodyStart === -1 ? section : section.slice(0, bodyStart)
    // Git ends a path that contains a space with a tab.
    const file =
      /^\+\+\+ b\/(.*?)\t?$/m.exec(header)?.[1] ?? /^rename to ([^"].*)$/m.exec(header)?.[1]
    const isUnscopedRename = /^rename from /m.test(header) && !renamedSources.has(file)
    if (file && !isUnscopedRename) {
      sections.set(file, `${sections.get(file) ?? ''}${section}\n`)
    }
  }
  return sections
}

/**
 * Every changed file's patch from a single git process.
 *
 * One `git diff` per file is what made the gate outlast a three-minute limit during upstream syncs:
 * the cost is process startup, once per changed file. Returns an empty map when the combined patch
 * cannot be read, so callers fall back to one file at a time.
 */
export function readPatchByFile(root, comparisonBase, renamedSources) {
  try {
    return splitPatchByFile(
      execFileSync(
        'git',
        [
          'diff',
          '--find-renames',
          '--unified=0',
          '--no-color',
          '--src-prefix=a/',
          '--dst-prefix=b/',
          comparisonBase,
          '--'
        ],
        { cwd: root, encoding: 'utf8', maxBuffer: MAX_PATCH_BYTES }
      ),
      renamedSources
    )
  } catch {
    return new Map()
  }
}

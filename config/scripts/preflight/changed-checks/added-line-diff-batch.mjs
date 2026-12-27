import { execFileSync } from 'node:child_process'

// The patch for a sync of tens of thousands of files is tens of megabytes; past this, callers diff per file.
const MAX_PATCH_BYTES = 400 * 1024 * 1024

/**
 * Split one `git diff --unified=0` patch into its per-file sections, keyed by the new path.
 *
 * With no context lines, every body line starts with `+`, `-`, `\` or `@@`, so `diff --git` at the
 * start of a line is always a new file. A path git had to quote is left out: the caller diffs it alone.
 */
export function splitPatchByFile(patch) {
  const sections = new Map()
  for (const section of patch.split(/^(?=diff --git )/m)) {
    const bodyStart = section.search(/^@@ /m)
    const header = bodyStart === -1 ? section : section.slice(0, bodyStart)
    // Git ends a path that contains a space with a tab.
    const file =
      /^\+\+\+ b\/(.*?)\t?$/m.exec(header)?.[1] ?? /^rename to ([^"].*)$/m.exec(header)?.[1]
    if (file) {
      sections.set(file, `${sections.get(file) ?? ''}${section}`)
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
export function readPatchByFile(root, comparisonBase) {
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
      )
    )
  } catch {
    return new Map()
  }
}

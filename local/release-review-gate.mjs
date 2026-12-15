#!/usr/bin/env node
/**
 * The release's review gate: a release may not be dispatched until the review of its resolution is
 * COMPLETE, and completeness is a manifest rather than a claim.
 *
 * Why this exists. On 2026-11-10 the 2026-11-10 sync shipped as `v1.4.214-np.49` after a review that
 * had spawned six slices and received findings from three. The reviewer returned "done", the summary
 * said "three slices completed", and nothing anywhere could tell a half-read resolution from a fully
 * read one — so the release was dispatched on a third of its review. Two of the six defects that
 * review did find were invisible to `pnpm tc` (one sat in a `@ts-nocheck` file), which is exactly the
 * class a review exists to catch and exactly the class a green test suite cannot.
 *
 * The fix is not diligence. `local/open-pr.mjs` already refuses a PR body without a review claim
 * line; the release had no equivalent, and `gh workflow run` accepted anything. So the dispatch path
 * is now `local/dispatch-release.mjs`, which refuses without a manifest that this file validates.
 *
 * What "complete" means, concretely: every slice the review planned has a verdict recorded, and no
 * slice carries an unresolved blocking finding. A slice that was dispatched and never reported is
 * recorded as `no-report` and FAILS — silence is the failure mode this gate was built for, so it may
 * not be represented by an absent field.
 *
 * Manifest: `local/sync/release-review/<revision>.json`, committed, so the review of a release is as
 * reviewable as the release itself.
 *
 *   node local/release-review-gate.mjs                    validate HEAD's manifest
 *   node local/release-review-gate.mjs --revision <sha>   validate another revision's
 *   node local/release-review-gate.mjs --print            print the manifest the gate expects
 *
 * The review itself is prepared, run and recorded by `local/release-review-packets.mjs`, whose
 * `--print` writes this manifest from the slices' own verdicts. This file stays the authority on
 * whether that manifest clears.
 *
 * Exit: 0 complete, 1 refuse, 2 usage.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { REVIEWER } from './pr-body-claims.mjs'
import { BLOCKING, SEVERITIES } from './review-packets/verdict.mjs'

const repoRoot = join(import.meta.dirname, '..')
const MANIFEST_DIR = 'local/sync/release-review'

/** A verdict a slice may carry and still let the release through. */
const REPORTED = 'reported'
/** A slice that was dispatched and never answered. Named so it can never be a missing field. */
const NO_REPORT = 'no-report'

export const manifestPath = (revision) => join(MANIFEST_DIR, `${revision}.json`)

/**
 * Paths a commit may touch without voiding the review it follows. The manifest records a revision, so
 * committing the manifest moves HEAD past the revision it names — a fixed point is impossible. The PR
 * gate already answers this: a later commit voids the review only if it changes code inside the
 * reviewed range, and commits that touch only docs do not. Same rule here.
 *
 * Why docs and not every `.md`: the release body's install instructions
 * (`.github/fork-release-notes.md`) and the skills an agent executes (under `.agents/skills` and
 * `resources`, the latter packaged by `extraResources`) are published or executed content, not
 * review records — a commit that edits them is a change nobody reviewed.
 *
 * Why `docs/**` is markdown-only, and `.mdx` only outside `docs/site`: that directory is a Next app
 * with real route handlers and compiled MDX, so neither a path prefix nor a `.mdx` suffix is a claim
 * about documentation.
 */
const REVIEW_NEUTRAL = [
  /^local\/sync\/release-review\//,
  /^docs\/.*\.md$/,
  /^docs\/(?!site\/).*\.mdx$/,
  /^(?:[^/]+\/)*[^/]+\.md$/
]

/** Files whose suffix does not make them documentation: published install instructions, and skills an agent executes. */
const NOT_DOCUMENTATION_PREFIXES = ['.github/', '.agents/', 'resources/']

/** True when every path could be committed after a review without invalidating it. */
export function reviewNeutralOnly(paths) {
  return paths.every(
    (path) =>
      REVIEW_NEUTRAL.some((pattern) => pattern.test(path)) &&
      !NOT_DOCUMENTATION_PREFIXES.some((prefix) => path.startsWith(prefix))
  )
}

function gitOut(args) {
  return execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' }).trim()
}

/**
 * A manifest whose reviewed revision differs from `revision` only by review-neutral paths, or by
 * nothing at all. Why: a squash merge (or a review manifest committed after the reviewed code) has
 * no ancestry to the reviewed SHA, but `git diff <reviewed> HEAD` still names exactly what changed.
 */
function manifestRevisionForHead(revision) {
  let names = []
  try {
    names = readdirSync(join(repoRoot, MANIFEST_DIR)).filter((name) => name.endsWith('.json'))
  } catch {
    return null
  }
  let headTree = null
  try {
    headTree = gitOut(['rev-parse', `${revision}^{tree}`])
  } catch {
    headTree = null
  }
  let best = null
  for (const name of names) {
    let manifest
    try {
      manifest = JSON.parse(readFileSync(join(repoRoot, MANIFEST_DIR, name), 'utf8'))
    } catch {
      continue
    }
    const sha = name.slice(0, -'.json'.length)
    // Why each candidate is checked: one complete, passing manifest must not be shadowed by an older
    // or incomplete file that happens to sort first.
    if (manifest?.revision !== sha || validateManifest(manifest, { revision: sha }).length) {
      continue
    }
    let matches = false
    try {
      const touched = gitOut(['diff', '--name-only', manifest.revision, revision])
        .split('\n')
        .filter(Boolean)
      matches = touched.every((path) => reviewNeutralOnly([path]))
    } catch {
      matches = false
    }
    // Why the recorded tree: a fresh clone may not carry the reviewed object; tree ids still diff.
    if (!matches && headTree && manifest.tree) {
      try {
        const treeDiff = gitOut(['diff', '--name-only', manifest.tree, headTree])
          .split('\n')
          .filter(Boolean)
        matches = treeDiff.every((path) => reviewNeutralOnly([path]))
      } catch {
        matches = false
      }
    }
    if (!matches) {
      continue
    }
    let mtimeMs = 0
    try {
      mtimeMs = statSync(join(repoRoot, MANIFEST_DIR, name)).mtimeMs
    } catch {
      mtimeMs = 0
    }
    if (!best || mtimeMs > best.mtimeMs) {
      best = { revision: sha, mtimeMs }
    }
  }
  return best?.revision ?? null
}

/**
 * The revision whose manifest governs `revision`: that revision itself, the newest ancestor whose
 * later commits touched only docs and review records, or a manifest for the same content when
 * history was rewritten. Null when none applies.
 */
export function reviewedRevision(revision) {
  if (existsSync(join(repoRoot, manifestPath(revision)))) {
    return { revision, behind: [] }
  }
  let shas = []
  try {
    shas = gitOut(['rev-list', '--max-count=25', revision]).split('\n').filter(Boolean)
  } catch {
    shas = []
  }
  for (const sha of shas.slice(1)) {
    if (!existsSync(join(repoRoot, manifestPath(sha)))) {
      continue
    }
    let touched = null
    try {
      touched = gitOut(['diff', '--name-only', sha, revision]).split('\n').filter(Boolean)
    } catch {
      touched = null
    }
    const blocking = touched === null ? [] : touched.filter((path) => !reviewNeutralOnly([path]))
    // Why stop at the first manifest-bearing ancestor: an earlier one would silently accept a range
    // that carries code, and the nearest is the review this release is actually standing on. When
    // that ancestor does not govern, fall through to the content check for a rewritten history.
    if (touched !== null && blocking.length === 0) {
      return { revision: sha, behind: touched }
    }
    break
  }
  // Why the content check: a squash merge lands the same content under a new SHA with no ancestry
  // back to the reviewed revision. A manifest whose only difference from HEAD is review-neutral
  // reviewed exactly this code.
  const matched = manifestRevisionForHead(revision)
  return matched ? { revision: matched, behind: [], sameTree: true } : null
}

function reviewerProblem(reviewer) {
  if (!reviewer || typeof reviewer !== 'object') {
    return `no reviewer recorded; the gate requires ${REVIEWER.name} at ${REVIEWER.thinking}`
  }
  const wrong = ['provider', 'alias', 'name', 'thinking'].filter(
    (key) => reviewer[key] !== REVIEWER[key]
  )
  return wrong.length
    ? `reviewer is ${JSON.stringify(reviewer)}, not ${JSON.stringify(REVIEWER)} (${wrong.join(', ')} differ)`
    : null
}

/**
 * Why the manifest carries two tiers. On 2026-11-21 the same 3.06 MB sync was reviewed twice: nine
 * consolidated Opus slices ($47.90) found 3 of the 10 blocking defects, the 435 fine slices ($351.65)
 * found all 10, and the cheap tier at fine granularity found 4 of 4 of the ones consolidation dropped
 * for $0.048. Granularity decides what is found; the model decides how it is judged. So a release now
 * needs BOTH: a fine sweep that finds, and REVIEWER's adjudication of every finding it raised.
 *
 * These rules are what make the cheap tier load-bearing rather than advisory — a sweep slice that never
 * answered fails, a finding nobody judged fails, and a BLOCKER neither fixed nor dismissed fails.
 */
function sweepProblems(manifest) {
  const problems = []
  const sweep = manifest.sweep
  if (!sweep || !Array.isArray(sweep.slices) || !sweep.slices.length) {
    problems.push(
      'no fine sweep recorded: the sweep is what finds the defects a consolidated slice reads past'
    )
    return problems
  }
  for (const slice of sweep.slices) {
    if (slice?.verdict !== REPORTED) {
      problems.push(
        `sweep slice ${slice?.id ?? '(unnamed)'} has no verdict (got ${JSON.stringify(slice?.verdict ?? null)})`
      )
    }
  }
  const adjudication = manifest.adjudication
  if (!adjudication || !Array.isArray(adjudication.slices) || !adjudication.slices.length) {
    problems.push(
      `no adjudication recorded: the sweep's findings were never judged by ${REVIEWER.name}`
    )
    return problems
  }
  for (const slice of adjudication.slices) {
    if (slice?.verdict !== REPORTED) {
      problems.push(
        `adjudication ${slice?.id ?? '(unnamed)'} has no report (got ${JSON.stringify(slice?.verdict ?? null)})`
      )
    }
  }
  const judged = new Map()
  for (const entry of Array.isArray(adjudication.judged) ? adjudication.judged : []) {
    const id = String(entry?.id ?? '')
    if (!id) {
      continue
    }
    if (judged.has(id)) {
      problems.push(`finding ${id} was judged more than once`)
    }
    judged.set(id, entry)
  }
  for (const slice of sweep.slices) {
    for (const finding of Array.isArray(slice?.findings) ? slice.findings : []) {
      const judgement = judged.get(String(finding.id))
      if (!judgement) {
        problems.push(`sweep finding ${finding.id} was never adjudicated`)
        continue
      }
      const real = judgement.real !== false
      if (real && !SEVERITIES.includes(judgement.severity)) {
        problems.push(
          `sweep finding ${finding.id} was judged real with severity ${JSON.stringify(judgement.severity ?? null)}`
        )
      }
      if (!real && !String(judgement.why ?? '').trim()) {
        problems.push(`sweep finding ${finding.id} was dismissed with no reason`)
      }
      if (real && BLOCKING.has(judgement.severity) && finding.status === 'open') {
        problems.push(
          `sweep finding ${finding.id} is ${judgement.severity} and neither fixed nor dismissed`
        )
      }
    }
  }
  return problems
}

/**
 * Every reason this manifest does not clear the gate. Returned as a list rather than thrown one at a
 * time, because a reader who is told all four problems fixes them in one pass instead of four.
 */
export function validateManifest(manifest, { revision } = {}) {
  const problems = []
  if (!manifest || typeof manifest !== 'object') {
    return ['no manifest: the review of this revision is not recorded']
  }
  if (revision && manifest.revision !== revision) {
    problems.push(
      `manifest is for ${String(manifest.revision).slice(0, 12)}, not the revision being released (${revision.slice(0, 12)})`
    )
  }
  const reviewer = reviewerProblem(manifest.reviewer)
  if (reviewer) {
    problems.push(reviewer)
  }

  const slices = Array.isArray(manifest.slices) ? manifest.slices : []
  if (!slices.length) {
    problems.push('no slices recorded: a review with no slice list cannot be shown to be complete')
  }
  problems.push(...sweepProblems(manifest))
  const waived = manifest.waiver && String(manifest.waiver.reason ?? '').trim()
  for (const slice of slices) {
    const id = slice?.id ?? '(unnamed)'
    if (slice?.verdict === NO_REPORT) {
      // Why a hard problem and not a warning: this is the 2026-11-10 failure itself. Three slices
      // were dispatched, none answered, and the release went out on the other three.
      problems.push(`slice ${id} was dispatched and never reported (verdict "${NO_REPORT}")`)
    } else if (slice?.verdict !== REPORTED) {
      problems.push(
        `slice ${id} has no verdict recorded (got ${JSON.stringify(slice?.verdict ?? null)})`
      )
    }
    const unresolved = Number(slice?.unresolved ?? 0)
    if (Number.isFinite(unresolved) && unresolved > 0) {
      problems.push(`slice ${id} carries ${unresolved} unresolved blocking finding(s)`)
    }
  }
  if (waived) {
    // A waiver is allowed to clear the slice and unresolved problems, never the reviewer or revision:
    // those are facts about which review happened, and a waiver cannot make a review be a different
    // review. It is reported by the dispatcher and belongs in the release body.
    return problems.filter((problem) =>
      /^(manifest is for|no reviewer|reviewer is|no slices)/.test(problem)
    )
  }
  return problems
}

function main(argv) {
  const args = new Map()
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--print') {
      args.set('print', true)
    } else if (argv[i].startsWith('--')) {
      args.set(argv[i].slice(2), argv[i + 1])
      i += 1
    }
  }
  let revision
  try {
    revision = args.get('revision') ?? gitOut(['rev-parse', 'HEAD'])
  } catch {
    console.error('release-review-gate: not a git repository')
    return 2
  }

  const found = args.get('print') ? { revision, behind: [] } : reviewedRevision(revision)
  if (args.get('print')) {
    console.log(
      JSON.stringify(
        {
          revision,
          base: '<the pre-sync fork tip>',
          upstream: '<the upstream commit merged in>',
          reviewer: REVIEWER,
          artifact: {
            kind: 'remerge-diff',
            path: '<git show --remerge-diff <merge> > file>',
            bytes: 0
          },
          slices: [
            {
              id: 'A',
              lines: '<start-end>',
              scope: '<what this slice covers>',
              verdict: REPORTED,
              blockers: 0,
              shouldFix: 0,
              minors: 0,
              nits: 0,
              unresolved: 0
            }
          ],
          waiver: null
        },
        null,
        2
      )
    )
    return 0
  }

  if (!found) {
    console.error(`release-review-gate: REFUSE — no review manifest for ${revision.slice(0, 12)}`)
    console.error(`  expected: ${manifestPath(revision)}`)
    console.error(
      `  record one from the review packets: node local/release-review-packets.mjs --write`
    )
    return 1
  }

  const reviewed = found.revision
  const path = join(repoRoot, manifestPath(reviewed))
  let manifest
  try {
    manifest = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    console.error(
      `release-review-gate: REFUSE — ${manifestPath(revision)} is not readable JSON: ${error.message}`
    )
    return 1
  }

  const problems = validateManifest(manifest, { revision: reviewed })
  const slices = Array.isArray(manifest.slices) ? manifest.slices : []
  const reported = slices.filter((slice) => slice?.verdict === REPORTED).length
  if (problems.length) {
    console.error(
      `release-review-gate: REFUSE — the review of ${reviewed.slice(0, 12)} is not complete (${reported}/${slices.length} slices reported)`
    )
    for (const problem of problems) {
      console.error(`  - ${problem}`)
    }
    if (manifest.waiver?.reason) {
      console.error(`  waiver recorded: ${manifest.waiver.reason}`)
    }
    console.error(
      '  re-run the missing slices, or record a waiver with a reason before dispatching'
    )
    return 1
  }

  const waived = Boolean(manifest.waiver?.reason)
  const sweepCount = (manifest.sweep?.slices ?? []).length
  const judgedCount = (manifest.adjudication?.judged ?? []).length
  console.log(
    `release-review-gate: PASS — ${reported}/${slices.length} slices reported, ${sweepCount} swept, ${judgedCount} finding(s) adjudicated by ${REVIEWER.name} at ${REVIEWER.thinking}, revision ${reviewed.slice(0, 12)}`
  )
  if (found.sameTree) {
    console.log(
      `  reviewed ${reviewed.slice(0, 12)}; same code as HEAD (history rewritten or review-neutral commits), which does not void it`
    )
  } else if (found.behind.length) {
    console.log(
      `  reviewed ${reviewed.slice(0, 12)}; ${found.behind.length} doc/review-record commit(s) since, which do not void it: ${found.behind.join(', ')}`
    )
  }
  if (waived) {
    console.log(`  WAIVED: ${manifest.waiver.reason}`)
  }
  return 0
}

if (process.argv[1] && import.meta.filename === process.argv[1]) {
  process.exitCode = main(process.argv.slice(2))
}

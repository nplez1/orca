// What the tick reads before it decides: the board, the item's own head, its linked worker and the PR
// (§4's inputs). Split from `local/loop-step.mjs` because the tick is the part with a deadline, and a
// reader that resolves an item's head from four records is the part that needs explaining.

import { execFile, execFileSync } from 'node:child_process'
import { join } from 'node:path'
import process from 'node:process'
import { promisify } from 'node:util'
import { resolvedGateCacheDir } from '../gate-verdict-cache.mjs'
import { recordedBaseRepro } from '../base-repro.mjs'
import { baseHoldIsRed } from '../base-health.mjs'
import { readIssue, readPullRequest } from './gh-reads.mjs'
import {
  artifactFor,
  buildState,
  ciState,
  countCaps,
  dispositionFor,
  gateArtifactFor,
  issueLinkOf,
  itemHead,
  parseItemList,
  parseWorkerShow,
  pullRequestOf,
  readGateMarkers,
  readHeadReport,
  stageOf,
  workerFacts
} from './loop-records.mjs'

const execFileAsync = promisify(execFile)

/** §10's board read: paged, so a page bound is reported rather than silently cutting the oldest items. */
export const BOARD = { limit: 100, maxPages: 5 }

export async function orcaJson(orca, args) {
  try {
    const { stdout } = await execFileAsync(orca, args, { encoding: 'utf8', maxBuffer: 1 << 26 })
    return JSON.parse(stdout)
  } catch (error) {
    // A refused call exits 1 but still carries its reason as the JSON envelope on stdout.
    const stdout = typeof error?.stdout === 'string' ? error.stdout.trim() : ''
    if (!stdout) {
      throw error
    }
    return JSON.parse(stdout)
  }
}

export async function readBoard(options) {
  const items = []
  let cursor = null
  for (let page = 0; page < BOARD.maxPages; page += 1) {
    const args = [
      'bot',
      'item',
      'list',
      '--bot',
      options.bot,
      '--all',
      '--limit',
      String(BOARD.limit),
      '--json'
    ]
    if (cursor) {
      args.push('--cursor', cursor)
    }
    const listed = parseItemList(JSON.stringify(await orcaJson(options.orca, args)))
    items.push(...listed.items)
    cursor = listed.nextCursor
    if (!cursor) {
      return { items, truncated: false }
    }
  }
  // Never silently: a board cut off at the page bound is a report, not a clean board (§12).
  return { items, truncated: true }
}

export function gitCommonDir() {
  return execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
    encoding: 'utf8'
  }).trim()
}

export function gitHead() {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  } catch {
    return null
  }
}

/** The files a revision changes against the fork base, or null when git cannot answer (§5 refuses a guess). */
export function changedFilesAgainst(revision, base = 'origin/main') {
  if (!revision) {
    return null
  }
  try {
    const out = execFileSync('git', ['diff', '--name-only', `${base}...${revision}`], {
      encoding: 'utf8',
      maxBuffer: 1 << 24
    })
    return out.split('\n').filter(Boolean)
  } catch {
    return null
  }
}

/** Every base a conflict was logged against, once each: the conflict count's own source. */
export function conflictBases(events, number) {
  return [
    ...new Set(
      (Array.isArray(events) ? events : [])
        .filter((row) => row?.item === number && row.conflict)
        .map((row) => String(row.baseRefOid ?? 'unknown'))
    )
  ]
}

/** The linked worker's own records: silence, liveness, and the park that is healthy rather than stalled. */
export async function readWorkerFor(orca, item, now) {
  const dispatch = (item.links ?? []).findLast((link) => link?.kind === 'dispatch')
  if (!dispatch) {
    return null
  }
  const ref = dispatch.latest ?? dispatch.ref
  try {
    const shown = parseWorkerShow(
      JSON.stringify(
        await orcaJson(orca, [
          'orchestration',
          'worker-show',
          '--dispatch',
          ref,
          '--full',
          '--json'
        ])
      )
    )
    return { ...workerFacts({ shown, link: dispatch, now }), ref }
  } catch {
    // An unreadable worker is not evidence of success or failure, so nothing about it is asserted.
    return {
      liveness: 'unverifiable',
      dead: false,
      silentMinutes: 0,
      livenessChecked: false,
      seek: ref,
      ask: null
    }
  }
}

/** base-repro's answer, or null when git or the recorded verdicts cannot give one (which is not "does not"). */
function recordedBaseReproOrNull(head) {
  try {
    return recordedBaseRepro({ head })
  } catch {
    return null
  }
}

/** One item's state, assembled from the records rather than from anything this process believes. */
export async function stateForItem({ item, options, context }) {
  const { commonDir, loopDir, events, hold, mergeHold, now } = context
  const pr = pullRequestOf(item.links)
  const live = pr ? readPullRequest(pr.ref) : null
  const reported = readHeadReport(loopDir, item.number)
  // Newest evidence first: a live PR head is the truth, then the operator's --head, then the head the
  // session reported after its own cheap checks, then the last head the loop acted on.
  const head =
    live?.headRefOid ?? options.head ?? reported?.head ?? itemHead(events, item.number) ?? null
  if (!head) {
    return { state: null, disposition: null, head: null }
  }
  const artifact =
    artifactFor({ dir: loopDir, events, number: item.number }) ??
    gateArtifactFor({ commonDir, events, number: item.number })
  const changed = changedFilesAgainst(head)
  const sinceArtifact =
    artifact?.head && artifact.head !== head ? changedFilesAgainst(head, artifact.head) : changed
  // base-repro answers from the recorded gate verdicts, not from a marker: nothing writes one, and the
  // verdicts per revision are the answer its own doc says it reads. An unreadable answer is null, which the
  // rows read as "not known", never as "does not reproduce".
  const baseReproVerdict = recordedBaseReproOrNull(head)
  const gates = readGateMarkers({
    commonDir,
    cacheDir: resolvedGateCacheDir({ commonDir, gitDir: null, root: process.cwd() }),
    allowlistPath: join(process.cwd(), 'local/unit-known-red.json'),
    head
  })
  // No merge marker is read: nothing writes `merge/<pr>.json`, so the `merging` stage had no producer and the
  // PR's own state (open → merged) is the truth the rows already read.
  const issue = issueLinkOf(item.links)
  const issueRead = issue ? readIssue(issue.ref) : null
  const disposition = dispositionFor({ doneMeans: item.doneMeans, changedFiles: changed })
  const state = buildState({
    item,
    stage: stageOf({ item, artifact, gates, pr: live ?? pr }),
    head: {
      sha: head,
      // §4's "head reported" is the session's own report, and its cheap-check verdict is the one it ran.
      reported: Boolean(reported) && reported.head === head,
      cheapChecks: reported?.head === head ? reported.cheapChecks : null,
      failing: reported?.head === head ? (reported.failing ?? []) : []
    },
    artifact,
    changedSinceArtifact: sinceArtifact,
    gates: gates
      ? {
          ...gates,
          baseRepro: baseReproVerdict,
          // Only a reproduced failure belongs to the base (§7 cause 3); a verdict that is merely *not
          // recorded* is not evidence against the item, so the branch still owns the fix.
          fixable: baseReproVerdict !== 'reproduces'
        }
      : null,
    caps: countCaps(events, item.number, now),
    disposition: disposition.disposition,
    hold,
    mergeHold,
    issue: issueState(issueRead),
    ci: live?.checks ? ciState(live.checks) : null,
    ciFailing: (live?.checks ?? [])
      .filter((check) => String(check.state ?? '').toUpperCase() === 'FAILURE')
      .map((check) => String(check.name ?? 'a check')),
    base: {
      /**
       * §7 cause 5 wants CONFLICTING seen twice, and "twice" means two different bases: counting ticks
       * would raise the stop on the second poll of one unchanged conflict.
       */
      baseRefOid: live?.baseRefOid ?? null,
      // GitHub's own two words: BEHIND is "the base moved", DIRTY is "it conflicts" (§4's rows).
      moved: live?.mergeStateStatus === 'BEHIND',
      conflict: live?.mergeStateStatus === 'DIRTY',
      // The bases already counted, so the first-conflict row can tell a base it has not acted on from a
      // rebase that left the same conflict in place.
      conflictBases: conflictBases(events, item.number),
      conflictCount: conflictBases(events, item.number).length
    },
    worker: await readWorkerFor(options.orca, item, now),
    merged: live?.state === 'merged' || pr?.state === 'merged',
    // The one writer of a red-base decision is `applyBaseHealth`, and what it writes is the hold flag, so the
    // flag's own source is the fact. §4's hold row answers first while it stands; this names why it was set.
    baseRed: baseHoldIsRed(context.holdRecord),
    guarded: disposition.guarded
  })
  // §4's stall row allows exactly one re-dispatch, and the count comes from the log rather than links.
  if (state.worker) {
    state.worker = { ...state.worker, redispatches: state.caps.workerRetries ?? 0 }
  }
  return { state, disposition, head }
}

/**
 * What the issue says about the item. Why a missing label is *not* `unlabelled`: §5 allows work that came
 * from the owner's chat, so a plain reference issue would cancel a live item every tick. The label event
 * is what knows a label went away, and it supplies `unlabelled` to the loop; `gh` only supplies `closed`.
 */
function issueState(read) {
  return read?.state === 'closed' ? 'closed' : 'open'
}

export function diffForReview(head) {
  if (!head) {
    return null
  }
  try {
    return execFileSync('git', ['diff', `origin/main...${head}`], {
      encoding: 'utf8',
      maxBuffer: 1 << 22
    }).slice(0, 400_000)
  } catch {
    return null
  }
}

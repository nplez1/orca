// Recording slice answers produced outside the claude CLI: the slice rounds are fanned out to pi
// subagents (DeepSeek for the bulk, the judgment tier for a fix re-check), and their replies come back
// as text. This writes the same `out-<id>.json` / `run-<id>.json` pair `--run` writes, so the manifest
// reader does not care who produced an answer — only that it parses and names its reviewer.
//
// Why the reviewer name is required: the manifest records which model answered each slice; a fallback
// that did not name itself would be attributed to the packet's reviewer, which is not who ran it.
import { writeFileSync } from 'node:fs'
import { outputPaths, readReport } from './verdict.mjs'

/**
 * Why strict about ids: an answer for a slice the packet never planned would record a verdict nothing
 * reads and leave the real slice silent, and a second answer would silently win over the first.
 */
export function recordSliceAnswers({ dir, packet, answers, reviewer }) {
  const planned = new Map(packet.slices.map((slice) => [slice.id, slice]))
  const problems = []
  const written = []
  const seen = new Set()
  for (const answer of answers) {
    const id = String(answer?.id ?? '')
    if (!planned.has(id)) {
      problems.push(`no slice ${JSON.stringify(id)} in this packet`)
      continue
    }
    if (seen.has(id)) {
      problems.push(`slice ${id} was answered twice`)
      continue
    }
    seen.add(id)
    const paths = outputPaths(dir, id)
    const cost = Number(answer.costUsd ?? 0)
    writeFileSync(
      paths.out,
      `${JSON.stringify(
        {
          type: 'result',
          subtype: 'success',
          is_error: false,
          result: String(answer.answer ?? ''),
          total_cost_usd: Number.isFinite(cost) ? cost : 0,
          reviewer
        },
        null,
        2
      )}\n`
    )
    writeFileSync(
      paths.run,
      `${JSON.stringify({ exitCode: 0, signal: null, recordedBy: 'record-slices', reviewer }, null, 2)}\n`
    )
    written.push(id)
  }
  const reported = []
  const unparsed = []
  for (const id of written) {
    const report = readReport(dir, id)
    if (report.status === 'reported') {
      reported.push(id)
    } else {
      unparsed.push({ id, problem: report.problem })
    }
  }
  return { reported, unparsed, problems }
}

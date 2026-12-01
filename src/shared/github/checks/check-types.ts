import type { GitLabProjectRef } from '../../gitlab/gitlab-types'

export type PRCheckDetail = {
  name: string
  status: 'queued' | 'in_progress' | 'completed'
  conclusion:
    | 'success'
    | 'failure'
    | 'cancelled'
    | 'timed_out'
    | 'neutral'
    | 'skipped'
    | 'pending'
    // Manual-approval suites may have no check run/rollup row yet block auto-merge as unstable; expose them separately.
    | 'action_required'
    | null
  url: string | null
  // Provider ISO times for when this check ran; absent when the host or read path has none.
  startedAt?: string
  completedAt?: string
  // Set only when the host proves this run was for a commit other than the review's current head.
  notLatestCommitSha?: string
  observedHeadSha?: string
  checkRunId?: number
  workflowRunId?: number
  // GitLab trace retrieval requires numeric job id, so carry it through the Checks row.
  gitlabJobId?: number
  gitlabJobProjectRef?: GitLabProjectRef
  gitlabAllowedFailure?: boolean
}

export type PRCheckAnnotation = {
  path: string | null
  startLine: number | null
  endLine: number | null
  annotationLevel: string | null
  title: string | null
  message: string
  rawDetails: string | null
}

export type PRCheckStep = {
  /** Provider step/node id, unique within a job; the stable React key and trace identity. */
  id?: string
  name: string
  status: string | null
  conclusion: string | null
  startedAt: string | null
  completedAt: string | null
  /**
   * Nested stages or steps below this one (a Jenkins stage's flow nodes).
   *
   * Why flat helpers must not recurse: `visibleCheckSteps` and `summarizeJobSteps` treat a job's
   * steps as one flat list, so walking `children` there would double-count outcomes. Only the
   * full-details tree renderer descends.
   */
  children?: PRCheckStep[]
  /** Provider-reported failure text (Jenkins `stageFlowNodes[].error.message`), if any. */
  errorMessage?: string | null
}

export type PRCheckJob = {
  id: number | null
  name: string
  status: string | null
  conclusion: string | null
  startedAt: string | null
  completedAt: string | null
  url: string | null
  logTail: string | null
  logState?: 'available' | 'empty' | 'error' | 'not_requested'
  steps: PRCheckStep[]
  /**
   * Which steps a details surface should list.
   *
   * GitHub Actions emits a long step list where only the failures are worth reading, while a CI
   * stage list (Jenkins) is short and every stage answers "where is this stuck?" — including the
   * one still running. Defaults to `failures-only` so existing providers keep their compact list.
   */
  stepRendering?: 'failures-only' | 'all'
}

export type PRCheckBuildParameter = {
  name: string
  /** Rendered value. Secret parameter values are masked by the provider client before they arrive. */
  value: string
  secret: boolean
}

export type PRCheckBuildCommit = {
  id: string
  message: string | null
  author: string | null
}

/**
 * Build-level facts a CI provider reports that have no home in the GitHub-shaped fields above.
 *
 * Why structured rather than prose: `title`/`summary`/`text` are written and localized by the
 * provider, but these are assembled by Orca, so they have to reach the renderer as data and go
 * out through `translate()`.
 */
export type PRCheckBuild = {
  /** Build identifier as the provider displays it (`1234`), or null when the link named no build. */
  number: string | null
  /** Milliseconds spent queued before starting, when the provider reports it separately. */
  queuedMs: number | null
  estimatedDurationMs: number | null
  /** Provider-authored phrase for what started the build. */
  triggeredBy: string | null
  parameters: PRCheckBuildParameter[]
  /** Commits the build ran against, newest first. Bounded by the provider client. */
  commits: PRCheckBuildCommit[]
}

export type PRCheckRunDetails = {
  name: string
  status: PRCheckDetail['status'] | (string & {}) | null
  conclusion: PRCheckDetail['conclusion'] | (string & {}) | null
  url: string | null
  detailsUrl: string | null
  startedAt: string | null
  completedAt: string | null
  title: string | null
  summary: string | null
  text: string | null
  annotations: PRCheckAnnotation[]
  jobs: PRCheckJob[]
  build?: PRCheckBuild
}

export type GitHubRerunPRChecksResult = { ok: true; count: number } | { ok: false; error: string }

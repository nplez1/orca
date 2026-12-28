/* oxlint-disable react-doctor/no-adjust-state-on-prop-change -- Why: Jira issue hydration, comments, transitions, priorities, and user options are loaded from provider IPC for the selected issue. */
import { useCallback, useEffect, useRef, useState } from 'react'
import { useAppStoreKey } from '@/store/use-app-store-keys'
import { jiraGetIssue } from '../runtime/jira/runtime-jira-client'
import type { jiraUpdateIssue } from '../runtime/jira/runtime-jira-client'
import type { RuntimeJiraSettings } from '@/runtime/jira/runtime-jira-target'
import type { JiraIssue } from '../../../shared/jira/jira-types'
import type { TaskSourceContext } from '../../../shared/work-items/task-source-context'
import { getJiraReadIdentity } from '../store/slices/jira/jira-read-coordination'
import { useJiraIssueComments } from './jira-issue-workspace-comments'
import { useJiraIssueSideData } from './jira-issue-workspace-side-data'
import type { JiraIssueWorkspaceDetailState } from './jira-issue-workspace-detail-contract'
import { jiraIssueRequestScope } from './task-page/jira/issue-workspace/jira-issue-mutation-queue'
import { useJiraIssueMutationState } from './task-page/jira/issue-workspace/use-jira-issue-mutation-state'
import { useJiraIssueWorkspaceRefresh } from './use-jira-issue-workspace-refresh'
import { useJiraIssueWorkspaceMutation } from './use-jira-issue-workspace-mutation'
import { submitJiraIssueFields } from './jira-issue-workspace-field-submission'
import {
  mergeJiraIssueHydration,
  type EditableJiraIssueField
} from './task-page/jira/issue-workspace/jira-issue-workspace-hydration'
import { useJiraIssueTitleDraft } from './task-page/jira/issue-workspace/use-jira-issue-title-draft'

function parseJiraLabels(text: string): Set<string> {
  return new Set(
    text
      .split(',')
      .map((label) => label.trim())
      .filter(Boolean)
  )
}

/** Hydrates one Jira issue and owns its mutations, shared by the Task view and
 *  the Issue pane. `fetchKey` hydrates from a bare key; neither input resets state. */
export function useJiraIssueWorkspaceDetail({
  issue,
  fetchKey = null,
  fetchSiteId = null,
  sprintBoard = null,
  providerSettings,
  sourceContext,
  refreshSignal = 0,
  onSprintChange
}: {
  issue: JiraIssue | null
  fetchKey?: string | null
  /** The linked workspace's own site, so a valid key reads back from the right one. */
  fetchSiteId?: string | null
  /** Board the issue's sprint can be changed on; omitted where no board is in scope. */
  sprintBoard?: { boardId: string; siteId: string } | null
  providerSettings: RuntimeJiraSettings
  sourceContext?: TaskSourceContext | null
  refreshSignal?: number
  /** Called once a sprint move is committed, so the surfaces listing this issue reload. */
  onSprintChange?: () => void
}): JiraIssueWorkspaceDetailState {
  const settings = useAppStoreKey('settings')
  const [fullIssue, setFullIssue] = useState<JiraIssue | null>(null)
  const [issueLoading, setIssueLoading] = useState(false)
  const [pendingField, setPendingField] = useState<string | null>(null)
  // The labels as last filled in, so a label a teammate adds later never counts as removed here.
  const [labelsSource, setLabelsSource] = useState('')
  const [labelsDraft, setLabelsDraft] = useState('')
  const [reloadSignal, setReloadSignal] = useState(0)
  const issueRequestIdRef = useRef(0)
  const lastReloadSignalRef = useRef(reloadSignal)
  const loadedRequestKeyRef = useRef<string | null>(null)
  const editedFieldsRef = useRef(new Set<EditableJiraIssueField>())
  // Bumped whenever the mutation scope changes, so a save that settles after a
  // selection moved to another issue does not clear the new issue's pending field.
  const scopeGenerationRef = useRef(0)

  const displayed = fullIssue ?? issue
  const siteId = displayed?.siteId ?? undefined
  const issueKey = displayed?.key ?? null
  // A board only means something on its own site, so the two must agree first.
  const sprintBoardId =
    sprintBoard && displayed?.siteId === sprintBoard.siteId ? sprintBoard.boardId : null

  const requestKey = jiraIssueRequestScope(displayed, sourceContext, settings)
  // Key on the raw prop: the displayed issue stays the previous one for a render after a switch.
  const hydrationScopeKey = jiraIssueRequestScope(issue, sourceContext, settings)
  const { titleDraft, setTitleDraft, sendTitle } = useJiraIssueTitleDraft(
    hydrationScopeKey,
    displayed?.title
  )
  const mutationContextKey = getJiraReadIdentity(settings, sourceContext).contextKey
  const labelsText = displayed?.labels.join(', ') ?? ''
  if (labelsSource !== labelsDraft && labelsDraft === labelsText) {
    setLabelsSource(labelsDraft)
  }

  useEffect(() => {
    const reloadRequested = lastReloadSignalRef.current !== reloadSignal
    lastReloadSignalRef.current = reloadSignal
    // Why skip: an optimistic patch hands a new object for the same key/site and must not re-hydrate.
    if (issue && !reloadRequested && loadedRequestKeyRef.current === hydrationScopeKey) {
      return
    }
    loadedRequestKeyRef.current = hydrationScopeKey
    // Why: bump before the reset branch so an in-flight fetch cannot land on a cleared issue.
    const fetchRequestId = ++issueRequestIdRef.current
    if (!issue && !fetchKey) {
      setFullIssue(null)
      setIssueLoading(false)
      return
    }
    const seed = issue ?? null
    setFullIssue(seed)
    if (seed) {
      setLabelsDraft(seed.labels.join(', '))
      setLabelsSource(seed.labels.join(', '))
    }
    setIssueLoading(true)

    void jiraGetIssue(
      providerSettings,
      seed?.key ?? fetchKey!,
      seed?.siteId ?? fetchSiteId ?? undefined
    )
      .then((result) => {
        if (fetchRequestId !== issueRequestIdRef.current || !result) {
          return
        }
        const edited = new Set(editedFieldsRef.current)
        setFullIssue((current) => mergeJiraIssueHydration(result, current, edited))
        const seedLabels = seed ? seed.labels.join(', ') : null
        if (!edited.has('labels')) {
          setLabelsDraft((draft) =>
            seedLabels === null || draft === seedLabels ? result.labels.join(', ') : draft
          )
        }
      })
      .catch(() => {})
      .finally(() => {
        if (fetchRequestId === issueRequestIdRef.current) {
          setIssueLoading(false)
        }
      })
  }, [issue, fetchKey, fetchSiteId, providerSettings, reloadSignal, hydrationScopeKey])

  // Reset per-scope mutation state when the scope moves to another issue/account/host/site.
  useEffect(() => {
    scopeGenerationRef.current += 1
    setPendingField(null)
    editedFieldsRef.current = new Set()
  }, [requestKey])

  // Why the cleanup: StrictMode double-mounts and a remount must re-run hydration,
  // not be mistaken for the same scope and skipped.
  useEffect(
    () => () => {
      issueRequestIdRef.current += 1
      loadedRequestKeyRef.current = null
    },
    []
  )

  const sideData = useJiraIssueSideData({
    providerSettings,
    issueKey,
    issueSiteId: siteId,
    sprintBoardId
  })
  const commentsState = useJiraIssueComments({
    providerSettings,
    issueKey,
    issueSiteId: siteId,
    requestKey: hydrationScopeKey
  })
  const reloadTransitions = sideData.reloadTransitions
  const reloadEditFields = sideData.reloadEditFields
  const retryComments = commentsState.retryComments

  const onStatusSettled = useCallback(
    () => displayed && void reloadTransitions(),
    [displayed, reloadTransitions]
  )

  const onCommentsChanged = useCallback(
    () => displayed && void retryComments(),
    [displayed, retryComments]
  )

  useJiraIssueMutationState({
    scope: requestKey,
    issue,
    displayed,
    editedFieldsRef,
    setFullIssue,
    setLabelsDraft,
    setLabelsSource: setLabelsDraft,
    onStatusSettled,
    onCommentsChanged
  })

  const { refreshIssue, refresh, refreshing } = useJiraIssueWorkspaceRefresh({
    displayed,
    providerSettings,
    sourceContext,
    editedFieldsRef,
    reloadTransitions,
    refreshSignal,
    setFullIssue
  })

  const mutateIssue = useJiraIssueWorkspaceMutation({
    displayed,
    requestKey,
    pendingField,
    mutationContextKey,
    providerSettings,
    siteId,
    sourceContext,
    sideData,
    scopeGenerationRef,
    editedFieldsRef,
    setPendingField,
    onSprintChange
  })

  const submitIssueFields = useCallback(
    (updates: Parameters<typeof jiraUpdateIssue>[2]) =>
      submitJiraIssueFields({
        displayed,
        pendingField,
        providerSettings,
        siteId,
        refreshIssue,
        reloadEditFields,
        setPendingField,
        updates
      }),
    [displayed, pendingField, providerSettings, siteId, refreshIssue, reloadEditFields]
  )

  const handleSaveTitle = useCallback(() => {
    if (!displayed) {
      return
    }
    const title = titleDraft.trim()
    if (!title || title === displayed.title) {
      setTitleDraft(displayed.title)
      return
    }
    setTitleDraft(title)
    // Why: a failed save is already surfaced by the toast; `mutateIssue` resolves
    // a result rather than rejecting, so no unhandled rejection can escape here.
    void sendTitle(async () => (await mutateIssue('title', { title }, { title })).ok)
  }, [displayed, mutateIssue, sendTitle, setTitleDraft, titleDraft])

  const handleSaveLabels = useCallback(() => {
    if (!displayed) {
      return
    }
    const typed = parseJiraLabels(labelsDraft)
    const filled = parseJiraLabels(labelsSource)
    const add = [...typed].filter((label) => !filled.has(label))
    const remove = [...filled].filter((label) => !typed.has(label))
    const removed = new Set(remove)
    const kept = displayed.labels.filter((label) => !removed.has(label))
    const labels = [...new Set([...kept, ...add])]
    setLabelsDraft(labels.join(', '))
    setLabelsSource(displayed.labels.join(', '))
    if (add.length === 0 && remove.length === 0) {
      return
    }
    void mutateIssue('labels', { labels, labelOperations: { add, remove } }, { labels })
  }, [displayed, labelsDraft, labelsSource, mutateIssue])

  const reload = useCallback((): void => {
    setReloadSignal((current) => current + 1)
  }, [])

  return {
    displayed,
    issueLoading,
    comments: commentsState.comments,
    commentsLoading: commentsState.commentsLoading,
    commentsError: commentsState.commentsError,
    transitions: sideData.transitions,
    transitionsLoading: sideData.transitionsLoading,
    transitionsError: sideData.transitionsError,
    priorities: sideData.priorities,
    prioritiesError: sideData.prioritiesError,
    users: sideData.users,
    usersError: sideData.usersError,
    editFields: sideData.editFields,
    editFieldsLoading: sideData.editFieldsLoading,
    editFieldsError: sideData.editFieldsError,
    sprintAssignment: sideData.sprintAssignment,
    sprintAssignmentError: sideData.sprintAssignmentError,
    pendingField,
    titleDraft,
    setTitleDraft,
    labelsDraft,
    setLabelsDraft,
    commentDraft: commentsState.commentDraft,
    setCommentDraft: commentsState.setCommentDraft,
    commentSubmitting: commentsState.commentSubmitting,
    canSubmitComment: commentsState.canSubmitComment,
    handleSaveTitle,
    handleSaveLabels,
    handleSubmitComment: commentsState.handleSubmitComment,
    retryComments: commentsState.retryComments,
    refreshing,
    refresh,
    reload,
    reloadTransitions,
    reloadEditFields,
    mutateIssue,
    submitIssueFields
  }
}

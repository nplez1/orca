import { useCallback, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import {
  getCommentBodySubmitState,
  hasBoundedCommentBodyText
} from '@/lib/source-control/review/comments/comment-body-submit-state'
import { useUnsentReviewText } from '@/lib/source-control/review/comments/use-unsent-review-text'
import { createNonSecureContextUuid as createBrowserUuid } from '../../../shared/identifiers/non-secure-context-uuid'
import { jiraAddIssueComment, jiraIssueComments } from '../runtime/jira/runtime-jira-client'
import type { RuntimeJiraSettings } from '@/runtime/jira/runtime-jira-target'
import type { JiraComment } from '../../../shared/jira/jira-types'
import { translate } from '@/i18n/i18n'
import { extractIpcErrorMessage } from '@/runtime/errors/ipc-error'
import { runAsyncTaskWithFailure } from '../lib/async-task-with-cleanup'

export type JiraIssueCommentsState = {
  comments: JiraComment[]
  commentsLoading: boolean
  commentsError: string | null
  commentDraft: string
  setCommentDraft: (value: string) => void
  commentSubmitting: boolean
  canSubmitComment: boolean
  handleSubmitComment: () => Promise<void>
  retryComments: () => void
}

/** Loads and posts comments for one Jira issue. Split out of
 *  `useJiraIssueWorkspaceDetail` so each hook stays within the file line cap. */
export function useJiraIssueComments({
  providerSettings,
  issueKey,
  issueSiteId,
  requestKey
}: {
  providerSettings: RuntimeJiraSettings
  issueKey: string | null
  issueSiteId: string | undefined
  /** Scope of the open issue, so an unsent comment outlives the sheet per issue. */
  requestKey?: string | null
}): JiraIssueCommentsState {
  const [comments, setComments] = useState<JiraComment[]>([])
  const [commentsLoading, setCommentsLoading] = useState(false)
  const [commentsError, setCommentsError] = useState<string | null>(null)
  const unsentComment = useUnsentReviewText(
    `jira\0${requestKey ?? `${issueSiteId ?? ''}\0${issueKey}`}\0comment`
  )
  const {
    body: commentDraft,
    setBody: setCommentDraft,
    send: sendComment,
    sending: commentSubmitting
  } = unsentComment
  const requestIdRef = useRef(0)
  const optimisticCommentsRef = useRef<JiraComment[]>([])

  const loadComments = useCallback(
    async (key: string, siteId: string | undefined, requestId: number): Promise<void> => {
      setCommentsLoading(true)
      setCommentsError(null)
      await runAsyncTaskWithFailure(
        async () => {
          let fetched = await jiraIssueComments(providerSettings, key, siteId)
          if (requestId !== requestIdRef.current) {
            return
          }
          const optimistic = optimisticCommentsRef.current
          if (optimistic.length > 0) {
            const fetchedIds = new Set(fetched.map((comment) => comment.id))
            fetched = [...fetched, ...optimistic.filter((comment) => !fetchedIds.has(comment.id))]
          }
          setComments(fetched)
        },
        (error) => {
          if (requestId === requestIdRef.current) {
            setCommentsError(
              extractIpcErrorMessage(
                error,
                translate(
                  'auto.components.JiraIssueWorkspace.failedToLoadComments',
                  'Failed to load comments.'
                )
              )
            )
          }
        },
        () => {
          if (requestId === requestIdRef.current) {
            setCommentsLoading(false)
          }
        }
      )
    },
    [providerSettings]
  )

  useEffect(() => {
    optimisticCommentsRef.current = []
    setComments([])
    setCommentsError(null)
    if (!issueKey) {
      setCommentsLoading(false)
      return
    }
    void loadComments(issueKey, issueSiteId, ++requestIdRef.current)
  }, [issueKey, issueSiteId, loadComments])

  const handleSubmitComment = useCallback(async (): Promise<void> => {
    if (!issueKey || commentSubmitting) {
      return
    }
    const bodyState = getCommentBodySubmitState(commentDraft)
    if (bodyState.status === 'empty') {
      return
    }
    if (bodyState.status === 'too-large-leading-whitespace') {
      toast.error(
        translate(
          'auto.components.JiraIssueWorkspace.commentTooLarge',
          'Comment is too large to submit safely.'
        )
      )
      return
    }
    await sendComment(async () => {
      const result = await jiraAddIssueComment(
        providerSettings,
        issueKey,
        bodyState.body,
        issueSiteId,
        // Why: this composer is Markdown — its toolbar inserts it and the thread
        // renders it — so the host has to convert it for the site.
        'markdown'
      )
      if (!result.ok) {
        throw new Error(result.error)
      }
      const comment: JiraComment = {
        id: result.id || createBrowserUuid(),
        body: bodyState.body,
        createdAt: new Date().toISOString(),
        user: { accountId: 'local', displayName: 'You' }
      }
      optimisticCommentsRef.current.push(comment)
      setComments((previous) =>
        previous.some(({ id }) => id === comment.id) ? previous : [...previous, comment]
      )
      return true
    }).catch((error: unknown) => {
      toast.error(
        extractIpcErrorMessage(
          error,
          translate(
            'auto.components.JiraIssueWorkspace.failedToAddComment',
            'Failed to add comment.'
          )
        )
      )
    })
  }, [commentDraft, commentSubmitting, issueKey, issueSiteId, providerSettings, sendComment])

  const retryComments = useCallback((): void => {
    if (issueKey) {
      void loadComments(issueKey, issueSiteId, ++requestIdRef.current)
    }
  }, [issueKey, issueSiteId, loadComments])

  return {
    comments,
    commentsLoading,
    commentsError,
    commentDraft,
    setCommentDraft,
    commentSubmitting,
    canSubmitComment: hasBoundedCommentBodyText(commentDraft),
    handleSubmitComment,
    retryComments
  }
}

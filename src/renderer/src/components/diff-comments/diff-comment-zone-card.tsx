import type { GitHubImageIntake } from '@/components/github/use-github-image-uploads'
import {
  diffCommentOwnerKey,
  type DiffCommentOwner
} from '@/store/slices/diff-comments/diff-comment-owner'
import type { RefObject } from 'react'
import type { Root } from 'react-dom/client'
import { toast } from 'sonner'
import { formatDiffComments } from '../../../../shared/file-review/diff-comments-format'
import { TooltipProvider } from '@/components/ui/tooltip'
import { PRCommentThreadCard } from '../pr-comment-inline/PRCommentThreadCard'
import type { RightPanelCommentSubmitResult } from '../right-sidebar/checks-panel/comments/right-panel-comment-composer'
import { appStoreActions } from '@/store/actions'
import { DiffCommentCard } from './DiffCommentCard'
import { DiffCommentDraftCard } from './DiffCommentDraftCard'
import type { DecoratedDiffComment } from './decorated-diff-comment'
import {
  NotesSendMenu,
  type NotesSendMenuScope
} from '../editor/review-note-delivery/NotesSendMenu'
import { NotesViewTabContext } from '../editor/review-note-delivery/notes-placement-workspace'
import { translate } from '@/i18n/i18n'
import { TranslationScopeProvider } from '@/i18n/translation-scope-provider'

export function getRenderSignature(
  comment: DecoratedDiffComment,
  formatCommentPrompt?: (comment: DecoratedDiffComment) => string
): string {
  return JSON.stringify({
    body: comment.body,
    sentAt: comment.sentAt ?? null,
    author: comment.author ?? null,
    authorAvatarUrl: comment.authorAvatarUrl ?? null,
    createdAtLabel: comment.createdAtLabel ?? null,
    url: comment.url ?? null,
    canDelete: comment.canDelete ?? null,
    canEdit: comment.canEdit ?? null,
    // Why: reply and resolve mutate the thread in place. Without these, an optimistic cache write
    // would leave the already-mounted zone showing the thread as it was when it was inserted.
    isBot: comment.isBot ?? null,
    thread: comment.thread
      ? {
          threadId: comment.thread.threadId ?? null,
          isResolved: comment.thread.isResolved,
          replies: comment.thread.replies.map((reply) => ({
            id: reply.id,
            body: reply.body,
            author: reply.author,
            createdAt: reply.createdAt
          }))
        }
      : null,
    sendPrompt: formatCommentPrompt ? formatCommentPrompt(comment) : null
  })
}

function getSingleCommentSendScopes(
  comment: DecoratedDiffComment,
  formatCommentPrompt?: (comment: DecoratedDiffComment) => string
): NotesSendMenuScope<DecoratedDiffComment>[] {
  return [
    {
      id: 'note',
      label: translate(
        'auto.components.diff.comments.useDiffCommentDecorator.995fa28b50',
        'This note'
      ),
      notes: comment.sentAt ? [] : [comment],
      formatPrompt: (notes) =>
        formatCommentPrompt
          ? notes.map((note) => formatCommentPrompt(note)).join('\n\n')
          : formatDiffComments(notes)
    }
  ]
}

// Callbacks arrive as refs so the rendered props keep the decorator's identity semantics.
export type DiffCommentZoneCardContext = {
  owner: DiffCommentOwner | null
  worktreeId: string
  filePath: string
  activeGroupId: string
  viewTabId: string | null | undefined
  formatCommentPrompt?: (comment: DecoratedDiffComment) => string
  resizeZone: (commentId: string) => void
  onDeleteCommentRef: RefObject<(commentId: string) => void>
  onUpdateCommentRef: RefObject<((commentId: string, body: string) => Promise<boolean>) | undefined>
  /** Reply to a review thread's root comment. Absent on surfaces that cannot post. */
  onReplyToThreadRef?: RefObject<
    | ((comment: DecoratedDiffComment, body: string) => Promise<RightPanelCommentSubmitResult>)
    | undefined
  >
  /** Resolve or unresolve a review thread. Absent on surfaces that cannot mutate the thread. */
  onSetThreadResolvedRef?: RefObject<
    ((threadId: string, resolve: boolean) => void | Promise<unknown>) | undefined
  >
  /** Collapses an expanded thread back to its gutter marker. Absent where nothing draws markers. */
  onCollapseThreadRef?: RefObject<((commentId: string) => void) | undefined>
}

/** fork-comment-ok: callbacks are read at click time; a card re-renders only when its signature
 * changes, so a captured ref is the one from when the zone was inserted, or `undefined`.
 */
function renderPRCommentThreadCard(
  root: Root,
  comment: DecoratedDiffComment,
  context: DiffCommentZoneCardContext
): void {
  const replyRef = context.onReplyToThreadRef
  const resolveRef = context.onSetThreadResolvedRef
  const collapseRef = context.onCollapseThreadRef
  const threadId = comment.thread?.threadId
  root.render(
    // View zones are separate React roots outside the app root, so App.tsx context providers don't reach them.
    <TooltipProvider delayDuration={400}>
      <PRCommentThreadCard
        comment={comment}
        onReply={
          replyRef
            ? (body) =>
                replyRef.current?.(comment, body) ??
                Promise.resolve({
                  ok: false,
                  error: translate(
                    'auto.components.diff.comments.diffCommentZoneCard.repliesUnavailable',
                    'Replies are unavailable here.'
                  )
                })
            : undefined
        }
        onSetResolved={
          resolveRef && threadId
            ? async (resolve) => {
                const setResolved = resolveRef.current
                // fork-comment-ok: the button shows wherever the ref is passed, target or not.
                let ok: unknown = false
                if (setResolved) {
                  try {
                    ok = await setResolved(threadId, resolve)
                  } catch {
                    ok = false
                  }
                }
                if (ok === false) {
                  toast.error(
                    setResolved
                      ? translate(
                          'auto.components.diff.comments.diffCommentZoneCard.resolveFailed',
                          'Could not update review thread. Check the GitHub API budget.'
                        )
                      : translate(
                          'auto.components.diff.comments.diffCommentZoneCard.resolveUnavailable',
                          'Resolving is unavailable here.'
                        )
                  )
                }
                return ok
              }
            : undefined
        }
        onCollapse={collapseRef ? () => collapseRef.current?.(comment.id) : undefined}
        onContentResize={() => context.resizeZone(comment.id)}
        observeRenderedSize
      />
    </TooltipProvider>
  )
}

export function renderDiffCommentZoneCard(
  root: Root,
  comment: DecoratedDiffComment,
  context: DiffCommentZoneCardContext
): void {
  const {
    owner,
    worktreeId,
    filePath,
    activeGroupId,
    formatCommentPrompt,
    resizeZone,
    onDeleteCommentRef,
    onUpdateCommentRef,
    viewTabId
  } = context
  if (comment.thread) {
    renderPRCommentThreadCard(root, comment, context)
    return
  }
  root.render(
    // View zones are separate React roots outside the app root, so App.tsx context providers don't reach them.
    <TranslationScopeProvider>
      <TooltipProvider>
        <DiffCommentCard
          editKey={`${owner ? diffCommentOwnerKey(owner) : ''}:${comment.id}`}
          lineNumber={comment.lineNumber}
          startLine={comment.startLine}
          body={comment.body}
          sentAt={comment.sentAt}
          author={comment.author}
          createdAtLabel={comment.createdAtLabel}
          url={comment.url}
          onDelete={
            comment.canDelete === false ? undefined : () => onDeleteCommentRef.current(comment.id)
          }
          onSubmitEdit={
            onUpdateCommentRef.current && comment.canEdit !== false
              ? async (body) => {
                  const fn = onUpdateCommentRef.current
                  if (!fn) {
                    return false
                  }
                  return fn(comment.id, body)
                }
              : undefined
          }
          onContentResize={() => resizeZone(comment.id)}
          observeRenderedSize
          headerActions={
            worktreeId && comment.author === undefined ? (
              <NotesViewTabContext value={viewTabId}>
                <NotesSendMenu
                  owner={owner}
                  worktreeId={worktreeId}
                  groupId={activeGroupId}
                  modeIdParts={['diff-comment-note', worktreeId, filePath, comment.id]}
                  scopes={getSingleCommentSendScopes(comment, formatCommentPrompt)}
                  targetModeLabel={translate(
                    'auto.components.diff.comments.useDiffCommentDecorator.995fa28b50',
                    'This note'
                  )}
                  triggerClassName="orca-diff-comment-edit"
                  disabledTooltip={translate(
                    'auto.components.diff.comments.diffCommentZoneCard.noteAlreadySent',
                    'Note already sent'
                  )}
                  onDelivered={(notes) =>
                    void (owner && appStoreActions.clearDeliveredDiffComments(owner, notes))
                  }
                />
              </NotesViewTabContext>
            ) : null
          }
        />
      </TooltipProvider>
    </TranslationScopeProvider>
  )
}

export type DiffCommentDraftCardContext = {
  imageUploadAddress?: GitHubImageIntake['address']
  placeholder?: string
  submitLabel?: string
  submittingLabel?: string
  initialBody?: string
  onBodyChange?: (body: string) => void
  resizeZone: () => void
  onCancel: () => void
  onSubmit: (body: string) => Promise<boolean>
}

export function renderDiffCommentDraftCard(
  root: Root,
  draft: { lineNumber: number; startLine?: number },
  {
    imageUploadAddress,
    placeholder,
    submitLabel,
    submittingLabel,
    initialBody,
    onBodyChange,
    resizeZone,
    onCancel,
    onSubmit
  }: DiffCommentDraftCardContext
): void {
  root.render(
    <TranslationScopeProvider>
      <TooltipProvider>
        <DiffCommentDraftCard
          imageUploadAddress={imageUploadAddress}
          lineNumber={draft.lineNumber}
          startLine={draft.startLine}
          placeholder={placeholder}
          submitLabel={submitLabel}
          submittingLabel={submittingLabel}
          initialBody={initialBody}
          onBodyChange={onBodyChange}
          onCancel={onCancel}
          onSubmit={onSubmit}
          onContentResize={resizeZone}
        />
      </TooltipProvider>
    </TranslationScopeProvider>
  )
}

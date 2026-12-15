/* eslint-disable max-lines -- Why: upstream-owned and at its budget; the fork s delta rides inside it (+106 code lines), and splitting costs a permanent sync hunk. */
import { pathSpellingMatcher } from '../../../../shared/git/status/git-path-decoration'
import { lazyWorktreeHostFoldsUnicodeSpellings } from '@/runtime/hosts/platform/worktree-host-folds-unicode-spellings'
import { useCallback, useEffect, useMemo, useRef } from 'react'
import type { GitHubImageIntake } from '@/components/github/use-github-image-uploads'
import {
  diffCommentOwnerKey,
  type DiffCommentOwner
} from '@/store/slices/diff-comments/diff-comment-owner'
import type { editor as monacoEditor } from 'monaco-editor'
import { createRoot, type Root } from 'react-dom/client'
import { getCommentBodyLayoutLineCount } from '@/lib/source-control/review/comments/comment-body-line-count'
import { useTranslate } from '@/i18n/use-translate'
import { useAppStoreKey } from '@/store/use-app-store-keys'
import {
  useDiffCommentAddButtonOverlay,
  type DiffCommentAddButtonOverlayHandle
} from './diff-comment-add-button-overlay'
import { installDiffCommentAddNoteShortcut } from './diff-comment-add-note-shortcut'
import { useDiffCommentLineSets } from './use-diff-comment-line-sets'
import { installDiffCommentZoneMouseDownStopper } from './diff-comment-zone-mouse-events'
import { getRenderSignature, renderDiffCommentZoneCard } from './diff-comment-zone-card'
import type { DecoratedDiffComment } from './decorated-diff-comment'
import {
  resizeDiffCommentZone,
  ZONE_CHROME_PX,
  ZONE_LINE_PX,
  ZONE_MIN_PX,
  type ZoneEntry
} from './diff-comment-view-zone-entry'
import type { DiffCommentLineRange, DiffCommentLineTarget } from './diff-comment-line-range'
import { useDiffCommentDraftZone, type DiffCommentDraft } from './diff-comment-draft-zone'
import type { RightPanelCommentSubmitResult } from '../right-sidebar/checks-panel/comments/right-panel-comment-composer'
import { appStoreActions } from '@/store/actions'

export type { DiffCommentDraft }

type DecoratorArgs = {
  captureCreateComment?: boolean
  commentOwner?: DiffCommentOwner | null
  editor: monacoEditor.ICodeEditor | null
  // Monaco destroys model-scoped view zones on model swap, so rebuild even though the editor object is stable.
  monacoModelIdentity?: string
  filePath: string
  worktreeId: string
  comments: readonly DecoratedDiffComment[]
  commentableLineNumbers?: readonly number[]
  /**
   * Lines whose gutter slot is already occupied by another control — a collapsed review thread's
   * bubble. The add-note "+" is not drawn there, so hovering a commented line can only offer the
   * conversation. The Add Review Note chord still opens a note on such a line.
   */
  gutterOccupiedLineNumbers?: readonly number[]
  addButtonLabel?: string
  pendingCommentTarget?: DiffCommentLineTarget | null
  // Markdown editors already bind this chord through their input bindings.
  addNoteShortcutEnabled?: boolean
  onCreateComment?: (args: {
    lineNumber: number
    startLine?: number
    body: string
  }) => Promise<boolean>
  imageUploadAddress?: GitHubImageIntake['address']
  draftPlaceholder?: string
  draftSubmitLabel?: string
  canOpenDraft?: boolean
  onAddCommentClick?: (args: { lineNumber: number; startLine?: number; top: number }) => void
  onDeleteComment: (commentId: string) => void
  // Present only on surfaces that allow editing (local diffs); PR review notes are remote and can't be edited here.
  onUpdateComment?: (commentId: string, body: string) => Promise<boolean>
  formatCommentPrompt?: (comment: DecoratedDiffComment) => string
  // Review-thread actions. Omitted by surfaces that only draw local notes, which is what keeps the
  // note card and the review card apart without a second zone pipeline.
  onReplyToThread?: (
    comment: DecoratedDiffComment,
    body: string
  ) => Promise<RightPanelCommentSubmitResult>
  onSetThreadResolved?: (threadId: string, resolve: boolean) => void | Promise<unknown>
  onCollapseThread?: (commentId: string) => void
  // Why: a review thread renders taller than its root body (replies, composer). Monaco fixes
  // heightInPx at insertion, so an estimate that only counts the root body starts too short.
  estimateZoneHeight?: (comment: DecoratedDiffComment) => number
  // Pending scroll-to-note id from the sidebar; decorator reveals the line and acks so the same id can be re-requested later.
  pendingScrollCommentId?: string | null
  onPendingScrollConsumed?: () => void
}

export function useDiffCommentDecorator({
  captureCreateComment = false,
  commentOwner = null,
  editor,
  monacoModelIdentity,
  filePath,
  worktreeId,
  comments,
  commentableLineNumbers,
  gutterOccupiedLineNumbers,
  addButtonLabel,
  pendingCommentTarget = null,
  addNoteShortcutEnabled = false,
  onCreateComment,
  imageUploadAddress,
  draftPlaceholder,
  draftSubmitLabel,
  canOpenDraft,
  onAddCommentClick,
  onDeleteComment,
  onUpdateComment,
  formatCommentPrompt,
  onReplyToThread,
  onSetThreadResolved,
  onCollapseThread,
  estimateZoneHeight,
  pendingScrollCommentId,
  onPendingScrollConsumed
}: DecoratorArgs): void {
  const t = useTranslate()
  const resolvedAddButtonLabel =
    addButtonLabel ??
    t('auto.components.diff.comments.DiffCommentPopover.f6c449191e', 'Add note for the AI')
  const ownerKey = commentOwner ? diffCommentOwnerKey(commentOwner) : null
  const clearDeliveredDiffComments = appStoreActions.clearDeliveredDiffComments
  const activeGroupId = useAppStoreKey('activeGroupIdByWorktree', (activeGroupIdByWorktree) =>
    worktreeId ? (activeGroupIdByWorktree[worktreeId] ?? worktreeId) : worktreeId
  )
  const hoverLineRef = useRef<number | null>(null)
  const overlayRef = useRef<DiffCommentAddButtonOverlayHandle | null>(null)
  const pendingCommentRangeRef = useRef<DiffCommentLineRange | null>(null)
  const setPendingCommentRange = useCallback((range: DiffCommentLineRange | null): void => {
    pendingCommentRangeRef.current = range
    overlayRef.current?.setPendingRange(range)
  }, [])
  // Reuse one root per zone so body edits preserve Monaco DOM and selection.
  const zonesRef = useRef<Map<string, ZoneEntry>>(new Map())
  // Keep scroll requests across renders while waiting for layout.
  const pendingScrollRef = useRef<string | null>(null)
  // Stash the diff-zones effect's scrollToZone closure so the request-effect can invoke the latest version.
  const scrollToZoneRef = useRef<((commentId: string) => void) | null>(null)
  const scrollToZoneFrameRef = useRef<number | null>(null)

  // Read current inline callbacks without tearing down zones on every parent render.
  const onDeleteCommentRef = useRef(onDeleteComment)
  const onUpdateCommentRef = useRef(onUpdateComment)
  const onReplyToThreadRef = useRef(onReplyToThread)
  const onSetThreadResolvedRef = useRef(onSetThreadResolved)
  const onCollapseThreadRef = useRef(onCollapseThread)
  const onPendingScrollConsumedRef = useRef(onPendingScrollConsumed)
  // Stash in an effect rather than during render: a render-time ref write is impure
  // (react-doctor/no-ref-current-in-render). Every reader runs from a handler, a rAF, or a later
  // effect. No dependency list on purpose — callers pass inline arrows, so the point is to re-stash
  // the latest of each on every commit (a dep array of fresh arrows would be recreated every render).
  useEffect(() => {
    onDeleteCommentRef.current = onDeleteComment
    onUpdateCommentRef.current = onUpdateComment
    onReplyToThreadRef.current = onReplyToThread
    onSetThreadResolvedRef.current = onSetThreadResolved
    onCollapseThreadRef.current = onCollapseThread
    onPendingScrollConsumedRef.current = onPendingScrollConsumed
  })

  const { onAddCommentClickRef, isDraftOpen } = useDiffCommentDraftZone({
    imageUploadAddress,
    captureCreateComment,
    editor,
    monacoModelIdentity,
    onCreateComment,
    draftPlaceholder,
    draftSubmitLabel,
    canOpenDraft,
    onAddCommentClick
  })

  const cancelScrollToZoneFrame = useCallback((): void => {
    if (scrollToZoneFrameRef.current === null) {
      return
    }
    cancelAnimationFrame(scrollToZoneFrameRef.current)
    scrollToZoneFrameRef.current = null
  }, [])

  // The line filters this decorator's "+" obeys; the hook owns how each is keyed.
  const { commentableLineSet, gutterOccupiedLineSet } = useDiffCommentLineSets(
    commentableLineNumbers,
    gutterOccupiedLineNumbers
  )

  // Kept apart from the zone teardown below, whose deps must mirror the zone-creating effect.
  useDiffCommentAddButtonOverlay({
    editor,
    monacoModelIdentity,
    addButtonLabel: resolvedAddButtonLabel,
    commentableLineSet,
    gutterOccupiedLines: gutterOccupiedLineSet,
    hoverLineRef,
    onAddCommentClickRef,
    pendingRangeRef: pendingCommentRangeRef,
    overlayRef
  })

  const pendingLineNumber = pendingCommentTarget?.lineNumber ?? null
  const pendingStartLine = pendingCommentTarget?.startLine ?? null
  useEffect(() => {
    const range =
      pendingLineNumber === null
        ? null
        : { startLine: pendingStartLine ?? pendingLineNumber, endLine: pendingLineNumber }
    setPendingCommentRange(range)
  }, [pendingLineNumber, pendingStartLine, setPendingCommentRange])

  const hasDraftComposer = onCreateComment !== undefined
  useEffect(() => {
    if (!editor || !addNoteShortcutEnabled) {
      return
    }
    return installDiffCommentAddNoteShortcut({
      editor,
      commentableLineSet,
      // Open composers and live drags own the chord; reopening at the editor selection would move the draft. Synchronous draft mounting also claims same-turn repeats.
      isComposerOpen: () =>
        isDraftOpen() ||
        pendingCommentRangeRef.current !== null ||
        overlayRef.current?.isDragging() === true,
      onOpenComposer: (args) => {
        // Legacy popovers commit through React: claim same-turn repeats until their target clears. Inline drafts have no target to release this claim.
        if (!hasDraftComposer) {
          setPendingCommentRange({
            startLine: args.startLine ?? args.lineNumber,
            endLine: args.lineNumber
          })
        }
        onAddCommentClickRef.current(args)
      }
    })
  }, [
    addNoteShortcutEnabled,
    commentableLineSet,
    editor,
    hasDraftComposer,
    isDraftOpen,
    monacoModelIdentity,
    onAddCommentClickRef,
    setPendingCommentRange
  ])

  // Deps must stay a subset of the zone-creating effect's, or a teardown here is never followed by a rebuild.
  useEffect(() => {
    if (!editor) {
      return
    }

    const zones = zonesRef.current

    return () => {
      // Clear zones synchronously; defer root unmounts until after React 19’s commit to avoid unmount-while-rendering warnings.
      const rootsToUnmount = Array.from(zones.values(), (z) => {
        z.disposeMouseDownStopper()
        return z.root
      })
      // Remove Monaco zones too; clearing tracking alone strands blank gaps in a live editor.
      if (zones.size > 0) {
        const zoneIds = Array.from(zones.values(), (z) => z.zoneId)
        editor.changeViewZones((accessor) => {
          for (const zoneId of zoneIds) {
            accessor.removeZone(zoneId)
          }
        })
      }
      zones.clear()
      if (rootsToUnmount.length > 0) {
        queueMicrotask(() => {
          for (const root of rootsToUnmount) {
            root.unmount()
          }
        })
      }
      cancelScrollToZoneFrame()
      pendingScrollRef.current = null
      scrollToZoneRef.current = null
    }
  }, [cancelScrollToZoneFrame, editor, monacoModelIdentity, ownerKey])

  const relevantComments = useMemo(() => {
    const matchesPath = pathSpellingMatcher(
      filePath,
      lazyWorktreeHostFoldsUnicodeSpellings(worktreeId)
    )
    return comments.filter((c) => c.worktreeId === worktreeId && matchesPath(c.filePath))
  }, [comments, filePath, worktreeId])

  useEffect(() => {
    if (!editor) {
      return
    }

    const relevantMap = new Map(relevantComments.map((c) => [c.id, c]))

    const zones = zonesRef.current
    // Unmounting a root inside changeViewZones races Monaco's zone bookkeeping; collect roots and unmount after the batch.
    const rootsToUnmount: Root[] = []

    const resizeZone = (commentId: string): void => {
      const entry = zones.get(commentId)
      if (!entry) {
        return
      }
      resizeDiffCommentZone(editor, entry)
    }

    // Center on the line/card pair with includeZones=true; defer past DiffViewer’s restore frame so cached scroll cannot override this request.
    const scrollToZone = (commentId: string): void => {
      cancelScrollToZoneFrame()
      scrollToZoneFrameRef.current = requestAnimationFrame(() => {
        scrollToZoneFrameRef.current = null
        const entry = zones.get(commentId)
        if (!entry || !editor.getModel()) {
          return
        }
        if (pendingScrollRef.current !== commentId) {
          return
        }
        const top = editor.getTopForLineNumber(entry.delegate.afterLineNumber, true)
        const editorHeight = editor.getLayoutInfo().height
        editor.setScrollTop(Math.max(0, top - editorHeight / 2))
        pendingScrollRef.current = null
        onPendingScrollConsumedRef.current?.()
      })
    }
    scrollToZoneRef.current = scrollToZone

    const renderCard = (root: Root, comment: DecoratedDiffComment): void => {
      renderDiffCommentZoneCard(root, comment, {
        owner: commentOwner,
        worktreeId,
        filePath,
        activeGroupId,
        formatCommentPrompt,
        resizeZone,
        onDeleteCommentRef,
        onUpdateCommentRef,
        onReplyToThreadRef,
        onSetThreadResolvedRef,
        onCollapseThreadRef,
        clearDeliveredDiffComments
      })
    }

    editor.changeViewZones((accessor) => {
      // Keep surviving zones to preserve focus and selection.
      for (const [commentId, entry] of zones) {
        if (!relevantMap.has(commentId)) {
          accessor.removeZone(entry.zoneId)
          entry.disposeMouseDownStopper()
          rootsToUnmount.push(entry.root)
          zones.delete(commentId)
          // Deleted notes must not leave scroll requests for a reused ID.
          if (pendingScrollRef.current === commentId) {
            pendingScrollRef.current = null
          }
        }
      }

      for (const c of relevantComments) {
        if (zones.has(c.id)) {
          continue
        }
        const dom = document.createElement('div')
        dom.className = 'orca-diff-comment-inline'
        // Stop editor selection/focus theft while allowing card button clicks.
        const disposeMouseDownStopper = installDiffCommentZoneMouseDownStopper(dom)

        const root = createRoot(dom)

        // Monaco never remeasures inserted zones; underestimate and the card overlaps the next line.
        const lineCount = getCommentBodyLayoutLineCount(c.body)
        const estimatedHeight = estimateZoneHeight
          ? estimateZoneHeight(c)
          : ZONE_CHROME_PX + lineCount * ZONE_LINE_PX
        const heightInPx = Math.max(ZONE_MIN_PX, estimatedHeight)

        // Let card DOM receive mouse events instead of routing them to Monaco.
        const commentId = c.id
        const delegate: monacoEditor.IViewZone = {
          afterLineNumber: c.lineNumber,
          heightInPx,
          domNode: dom,
          suppressMouseDown: false,
          // The first layout callback resolves waiting scroll requests without polling.
          onDomNodeTop: () => {
            const entry = zones.get(commentId)
            if (!entry) {
              return
            }
            const wasLaidOut = entry.laidOut
            entry.laidOut = true
            if (!wasLaidOut && pendingScrollRef.current === commentId) {
              scrollToZone(commentId)
            }
          }
        }
        const zoneId = accessor.addZone(delegate)
        zones.set(c.id, {
          zoneId,
          domNode: dom,
          delegate,
          root,
          disposeMouseDownStopper,
          lastRenderSignature: getRenderSignature(c, formatCommentPrompt),
          laidOut: false
        })
        renderCard(root, c)
      }

      for (const c of relevantComments) {
        const entry = zones.get(c.id)
        if (!entry) {
          continue
        }
        const renderSignature = getRenderSignature(c, formatCommentPrompt)
        if (entry.lastRenderSignature === renderSignature) {
          continue
        }
        entry.lastRenderSignature = renderSignature
        renderCard(entry.root, c)
      }
    })

    if (rootsToUnmount.length > 0) {
      queueMicrotask(() => {
        for (const root of rootsToUnmount) {
          root.unmount()
        }
      })
    }
    // Teardown belongs to the editor-scoped effect; per-comment cleanup would wipe every zone and flicker.
  }, [
    activeGroupId,
    cancelScrollToZoneFrame,
    clearDeliveredDiffComments,
    commentOwner,
    ownerKey,
    relevantComments,
    editor,
    estimateZoneHeight,
    filePath,
    formatCommentPrompt,
    monacoModelIdentity,
    worktreeId
  ])

  // Resolve scroll requests here after layout or in onDomNodeTop before layout, sharing pendingScrollRef.
  useEffect(() => {
    if (!editor) {
      return
    }
    // Drop cleared or foreign requests before a late layout callback can use them.
    if (!pendingScrollCommentId || !relevantComments.some((c) => c.id === pendingScrollCommentId)) {
      cancelScrollToZoneFrame()
      pendingScrollRef.current = null
      return
    }
    pendingScrollRef.current = pendingScrollCommentId
    const entry = zonesRef.current.get(pendingScrollCommentId)
    if (entry?.laidOut) {
      scrollToZoneRef.current?.(pendingScrollCommentId)
    }
  }, [
    cancelScrollToZoneFrame,
    editor,
    relevantComments,
    pendingScrollCommentId,
    monacoModelIdentity
  ])
}

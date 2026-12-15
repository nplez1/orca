/* eslint-disable max-lines -- Why: upstream-owned file the 2026-12 sync pushed over the budget through merged lines; splitting costs a permanent sync hunk. */
import React, { useEffect, useId, useState } from 'react'
import { useAppStore } from '@/store/index'
import {
  LOCAL_EXECUTION_HOST_ID,
  getRepoExecutionHostId,
  normalizeExecutionHostId
} from '../../../../../../shared/execution-host/execution-host'
import {
  MAIN_WINDOW_KEY,
  type WindowClaims,
  type WorkspaceWindowClaim
} from '../../../../../../shared/window-ownership/window-claims'
import type { WindowMoveDestinationsResult } from '../../../../../../shared/window-ownership/window-ownership-contracts'
import {
  folderWorkspaceKey,
  parseWorkspaceKey
} from '../../../../../../shared/workspace/identity/workspace-scope'
import { readHostBots } from '@/lib/bot-catalog-snapshot'
import { getResolvedExecutionHostIdForWorktree } from '@/lib/workspace/ownership/resolved-worktree-execution-host'
import {
  getWindowMoveDestinations,
  ownerWindowKeyOfProject
} from '@/lib/workspace/ownership/window-ownership-client'
import { WorktreeBatchWindowMenuItems } from './WorktreeBatchWindowMenuItems'
import { WorktreeWindowMenuItems } from './WorktreeWindowMenuItems'
import { AgentRowAwareMenuContent } from './AgentRowMenuItems'
import { AgentRowMenuTargetContext, type AgentRowMenuTarget } from './agent-row-menu-target'
import {
  DropdownMenu,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { Bell, BellOff, Pin, PinOff, Unlink } from 'lucide-react'
import { cn } from '@/lib/class-names'
import { WorktreeRowOpenInSubMenu } from '../open/WorktreeRowOpenInSubMenu'
import { WorktreeDeveloperMenu } from '../open/WorktreeDeveloperMenu'
import { WorkspaceSleepMenuItems } from '../sleep/WorkspaceSleepMenuItems'
import { WorkspaceIdentityMenuItems } from '../../WorkspaceIdentityMenuItems'
import { EphemeralVmExtendLifetimeMenu } from '../../EphemeralVmExtendLifetimeMenu'
import { EphemeralVmContextMenuItems } from '../../EphemeralVmContextMenuItems'
import { WorkspaceVmLifecycleMenuItems } from '../sleep/WorkspaceVmLifecycleMenuItems'
import { isEventTargetInsideCurrentTarget } from '../../workspace-card/controller/worktree-card-dom-events'
import { useTranslate } from '@/i18n/use-translate'
import type { WorktreeContextMenuModel } from './use-worktree-context-menu-model'
import { WorktreeStatusMenuItems } from '../../workspace-status/presentation/WorktreeStatusMenuItems'
import { WorktreeWslHostStartMenuItem } from '../../workspace-card/host/WorktreeWslHostStartMenuItem'
import { WorktreeContextMenuOverlays } from './WorktreeContextMenuOverlays'
import { WorktreeNotificationMuteMenuItem } from './WorktreeNotificationMuteMenuItem'
import {
  WslMoveFolderWorkspaceMenuItem,
  WslMoveProjectMenuItem
} from '@/components/wsl-move/WslMoveProjectMenuItem'
import { WorktreeContextMenuDeleteItems } from './WorktreeContextMenuDeleteItems'
import {
  shouldShowWorktreeContextMenuDeleteShortcut,
  useWorktreeContextMenuDeleteShortcut
} from './use-worktree-context-menu-delete-shortcut'
import {
  WorktreeCopySubMenu,
  WorktreeLineageSubMenu,
  WorktreeProjectGroupSubMenu
} from './WorktreeContextMenuSubMenus'
import {
  WORKTREE_CONTEXT_MENU_SCOPE_ATTR,
  WorktreeContextMenuPortalScope,
  isFromWorkspaceAgentRow,
  isOwnedWorktreeContextMenuPortal,
  shouldIgnoreNestedWorktreeContextMenuScope,
  shouldRevealWorktreeDeveloperMenu,
  shouldUseNativeContextMenu
} from './worktree-context-menu-policy'
import { CLOSE_ALL_CONTEXT_MENUS_EVENT } from '@/lib/overlay-interaction/close-all-context-menus'
import { WorktreeHandToBotMenuItem } from '@/components/bots/hand-to-bot/WorktreeHandToBotMenuItem'

const AGENT_ROW_MENU_OPEN_ATTR = 'data-agent-row-menu-open'

export default function WorktreeContextMenuView({ model }: { model: WorktreeContextMenuModel }) {
  const {
    activeContextWorktrees,
    batchDeleteWorktrees,
    children,
    contentClassName,
    contextDeletePending,
    contextMenuOpenedAtRef,
    contextWorkspaceStatus,
    deletingContext,
    deletingSubtree,
    developerMenuRevealed,
    effectiveSelectedWorktrees,
    folderWorkspaceId,
    handleAssignWorkspaceStatus,
    handleCloseAutoFocus,
    handleCloseTerminals,
    handleDelete,
    handleRemoveParentLink,
    handleSleepSubtree,
    handleSleepSubtreeWithVm,
    handleTogglePin,
    handleToggleRead,
    showsUnread,
    hasAnyContextLineage,
    isDeleting,
    isMultiContext,
    lineageDescendantCount,
    menuOpen,
    menuPoint,
    onContextMenuSelect,
    repo,
    scopeRef,
    setContextWorktrees,
    setDeveloperMenuRevealed,
    setMenuOpenState,
    setMenuPoint,
    sleepLabel,
    sleepableWorktrees,
    subtreeSleepableWorktrees,
    suppressOpeningPointerEvent,
    worktree,
    workspaceStatuses
  } = model
  const t = useTranslate()
  const portalScope = useId()
  const [openedFromAgentRow, setOpenedFromAgentRow] = useState(false)
  const [openedWorkspaceClaim, setOpenedWorkspaceClaim] = useState<WorkspaceWindowClaim | null>(
    null
  )
  const [windowDestinations, setWindowDestinations] = useState<WindowMoveDestinationsResult | null>(
    null
  )
  // Match by event (capture and portal opens order the report differently); outlives close for focus return.
  const [openEvent, setOpenEvent] = useState<Event | null>(null)
  const [reportedRow, reportAgentRow] = useState<AgentRowMenuTarget | null>(null)
  const matchedRow = reportedRow?.event === openEvent ? reportedRow : null
  const agentRow = menuOpen ? matchedRow : null
  useEffect(() => {
    const row = agentRow?.element
    row?.setAttribute(AGENT_ROW_MENU_OPEN_ATTR, '')
    return () => row?.removeAttribute(AGENT_ROW_MENU_OPEN_ATTR)
  }, [agentRow])
  function handleMenuOpenChange(open: boolean): void {
    if (!open) {
      setWindowDestinations(null)
    }
    setMenuOpenState(open)
  }
  // Why here rather than in WorktreeContextMenuPopup: this view is the menu this fork renders, so
  // the shortcut has to be bound by the component that holds `menuOpen`.
  useWorktreeContextMenuDeleteShortcut({
    enabled:
      menuOpen &&
      !openedFromAgentRow &&
      !contextDeletePending &&
      shouldShowWorktreeContextMenuDeleteShortcut({
        isMultiContext,
        worktree,
        batchDeleteCount: batchDeleteWorktrees.length
      }),
    onDelete: handleDelete
  })
  const sleepItems = (
    <WorkspaceSleepMenuItems
      isMultiContext={isMultiContext}
      sleepLabel={sleepLabel}
      sleepDisabled={deletingContext || sleepableWorktrees.length === 0}
      descendantCount={lineageDescendantCount}
      subtreeSleepDisabled={deletingSubtree || subtreeSleepableWorktrees.length === 0}
      onSleep={handleCloseTerminals}
      onSleepSubtree={handleSleepSubtree}
    />
  )
  function openContextMenu(event: React.MouseEvent<HTMLDivElement>, fromPortal = false): void {
    event.preventDefault()
    contextMenuOpenedAtRef.current = Date.now()
    window.dispatchEvent(new Event(CLOSE_ALL_CONTEXT_MENUS_EVENT))
    const nextWorktrees = fromPortal
      ? [worktree]
      : (onContextMenuSelect?.(event) ?? effectiveSelectedWorktrees)
    setDeveloperMenuRevealed(event.altKey)
    setOpenedFromAgentRow(fromPortal || isFromWorkspaceAgentRow(event.currentTarget, event.target))
    setOpenEvent(event.nativeEvent)
    setContextWorktrees(nextWorktrees)
    const bounds = event.currentTarget.getBoundingClientRect()
    setMenuPoint({ x: event.clientX - bounds.left, y: event.clientY - bounds.top })
    if (nextWorktrees.length > 1 || worktree.isArchived) {
      setOpenedWorkspaceClaim(null)
      setWindowDestinations(null)
      setMenuOpenState(true)
      return
    }
    const state = useAppStore.getState()
    const hostId =
      normalizeExecutionHostId(worktree.hostId) ??
      (repo ? getRepoExecutionHostId(repo) : null) ??
      getResolvedExecutionHostIdForWorktree(state, worktree.id) ??
      LOCAL_EXECUTION_HOST_ID
    const workspaceClaim: WorkspaceWindowClaim = {
      kind: 'workspace',
      hostId,
      workspaceKey: worktree.id,
      ...(worktree.instanceId ? { instanceId: worktree.instanceId } : {})
    }
    const isBotHome =
      parseWorkspaceKey(worktree.id)?.type === 'folder' &&
      readHostBots(hostId).some((bot) => folderWorkspaceKey(bot.folderWorkspaceId) === worktree.id)
    const projectOwnerKey = repo ? ownerWindowKeyOfProject(hostId, repo.id) : MAIN_WINDOW_KEY
    const enclosingProjectWindow =
      repo && projectOwnerKey !== MAIN_WINDOW_KEY
        ? { windowKey: projectOwnerKey, label: repo.displayName }
        : null
    const describeWindow = (entry: WindowClaims): string | null => {
      const primary = entry.claims[0]
      if (!primary) {
        return null
      }
      if (primary.kind === 'project') {
        const ownerRepo = state.repos.find(
          (candidate) =>
            candidate.id === primary.repoId && getRepoExecutionHostId(candidate) === primary.hostId
        )
        return ownerRepo?.displayName ?? null
      }
      if (primary.kind === 'workspace') {
        const ownerWorktree = state.getKnownWorktreeById(primary.workspaceKey, primary.hostId)
        return ownerWorktree?.displayName || null
      }
      if (primary.kind === 'bot') {
        return readHostBots(primary.hostId).find((bot) => bot.id === primary.botId)?.name ?? null
      }
      return null
    }
    setOpenedWorkspaceClaim(workspaceClaim)
    setWindowDestinations(
      getWindowMoveDestinations(workspaceClaim, {
        isBotHome,
        enclosingProjectWindow,
        describeWindow
      })
    )
    setMenuOpenState(true)
  }
  return (
    <div
      ref={scopeRef}
      className="relative"
      data-agent-row-menu-scope={agentRow ? '' : undefined}
      {...{ [WORKTREE_CONTEXT_MENU_SCOPE_ATTR]: 'worktree' }}
      onContextMenuCapture={(event) => {
        if (
          !isEventTargetInsideCurrentTarget(event.currentTarget, event.target) ||
          shouldUseNativeContextMenu(event.target) ||
          shouldIgnoreNestedWorktreeContextMenuScope(event.currentTarget, event.target)
        ) {
          return
        }
        openContextMenu(event)
      }}
      onContextMenu={(event) => {
        // Portaled rows let the hover's selected-text Copy handler capture first.
        if (
          !event.defaultPrevented &&
          isOwnedWorktreeContextMenuPortal(event.target, portalScope)
        ) {
          event.stopPropagation()
          openContextMenu(event, true)
        }
      }}
      onClickCapture={(event) => {
        suppressOpeningPointerEvent(event)
      }}
    >
      <WorktreeContextMenuPortalScope.Provider value={portalScope}>
        <AgentRowMenuTargetContext.Provider value={reportAgentRow}>
          {children}
        </AgentRowMenuTargetContext.Provider>
      </WorktreeContextMenuPortalScope.Provider>
      <DropdownMenu open={menuOpen} onOpenChange={handleMenuOpenChange} modal={false}>
        <DropdownMenuTrigger asChild>
          <button
            aria-hidden
            tabIndex={-1}
            className="pointer-events-none absolute size-px opacity-0"
            style={{ left: menuPoint.x, top: menuPoint.y }}
          />
        </DropdownMenuTrigger>
        <AgentRowAwareMenuContent
          agentRow={matchedRow}
          worktreeId={worktree.id}
          openedFromKeyboard={openEvent instanceof PointerEvent && openEvent.pointerType === ''}
          onClose={() => handleMenuOpenChange(false)}
          className={cn('min-w-52', contentClassName)}
          sideOffset={0}
          align="start"
          onPointerUpCapture={suppressOpeningPointerEvent}
          onPointerDownCapture={(event) => {
            if (event.button === 0) {
              contextMenuOpenedAtRef.current = null
            }
          }}
          onMouseUpCapture={suppressOpeningPointerEvent}
          onClickCapture={suppressOpeningPointerEvent}
          onCloseAutoFocus={handleCloseAutoFocus}
        >
          {/* Why: the highlighted card already names a single worktree. */}
          {isMultiContext && (
            <DropdownMenuLabel>
              {t('auto.components.sidebar.WorktreeContextMenu.workspaceSection', 'Workspace')}
            </DropdownMenuLabel>
          )}
          {!isMultiContext && <WorktreeWslHostStartMenuItem worktreeId={worktree.id} />}
          {isMultiContext ? (
            sleepItems
          ) : (
            <WorkspaceVmLifecycleMenuItems
              worktreeId={worktree.id}
              hasSleepableActivity={sleepableWorktrees.length > 0}
              disabled={
                deletingContext ||
                (deletingSubtree &&
                  subtreeSleepableWorktrees.some((target) => target.id !== worktree.id))
              }
              onSleep={handleCloseTerminals}
              hasActiveDescendants={subtreeSleepableWorktrees.some(
                (target) => target.id !== worktree.id
              )}
              onSleepSubtree={handleSleepSubtreeWithVm}
              sleepItems={sleepItems}
              replacesSleep={lineageDescendantCount === 0}
            />
          )}
          {!isMultiContext && (
            <DropdownMenuItem onSelect={handleToggleRead} disabled={isDeleting}>
              {showsUnread ? <BellOff className="size-3.5" /> : <Bell className="size-3.5" />}
              {showsUnread
                ? t('auto.components.sidebar.WorktreeContextMenu.8dacff1fe0', 'Mark Read')
                : t('auto.components.sidebar.WorktreeContextMenu.f50603c6b2', 'Mark Unread')}
            </DropdownMenuItem>
          )}
          {!isMultiContext && (
            <EphemeralVmExtendLifetimeMenu workspaceId={worktree.id} disabled={isDeleting} />
          )}
          <EphemeralVmContextMenuItems model={model} />
          {!isMultiContext && (
            <WorktreeNotificationMuteMenuItem worktreeId={worktree.id} disabled={isDeleting} />
          )}
          {!openedFromAgentRow && (
            <>
              <WorktreeContextMenuDeleteItems model={model} />
              <DropdownMenuSeparator />
            </>
          )}
          {!isMultiContext && (
            <>
              <WorkspaceIdentityMenuItems model={model} />
              <DropdownMenuItem onSelect={handleTogglePin} disabled={isDeleting}>
                {worktree.isPinned ? <PinOff className="size-3.5" /> : <Pin className="size-3.5" />}
                {worktree.isPinned
                  ? t('auto.components.sidebar.WorktreeContextMenu.697d0f6e1b', 'Unpin')
                  : t('auto.components.sidebar.WorktreeContextMenu.3baa7d6507', 'Pin')}
              </DropdownMenuItem>
            </>
          )}
          <WorktreeStatusMenuItems
            contextWorkspaceStatus={contextWorkspaceStatus}
            deletingContext={deletingContext}
            isMultiContext={isMultiContext}
            onAssignWorkspaceStatus={handleAssignWorkspaceStatus}
            workspaceStatuses={workspaceStatuses}
          />
          {isMultiContext && (
            <WorktreeBatchWindowMenuItems
              worktrees={activeContextWorktrees}
              disabled={deletingContext}
            />
          )}
          {!isMultiContext && (
            <WorktreeHandToBotMenuItem worktree={worktree} disabled={isDeleting} />
          )}
          {!isMultiContext && (
            <>
              <DropdownMenuSeparator />
              {openedWorkspaceClaim ? (
                <WorktreeWindowMenuItems
                  claim={openedWorkspaceClaim}
                  resolved={windowDestinations}
                  disabled={isDeleting}
                />
              ) : null}
              <WorktreeRowOpenInSubMenu
                worktree={worktree}
                connectionId={repo?.connectionId ?? null}
                disabled={isDeleting}
              />
              <WorktreeCopySubMenu model={model} />
              <WorktreeLineageSubMenu model={model} />
              <WorktreeProjectGroupSubMenu model={model} />
              {folderWorkspaceId ? (
                <WslMoveFolderWorkspaceMenuItem folderWorkspaceId={folderWorkspaceId} />
              ) : repo ? (
                // Why: the repo header's menu shows only when grouped by project (#53572).
                <WslMoveProjectMenuItem repo={repo} />
              ) : null}
            </>
          )}
          {isMultiContext && hasAnyContextLineage ? (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={handleRemoveParentLink} disabled={deletingContext}>
                <Unlink className="size-3.5" />
                {t('auto.components.sidebar.WorktreeContextMenu.579b1a8e61', 'Remove from Parent')}
              </DropdownMenuItem>
            </>
          ) : null}
          {shouldRevealWorktreeDeveloperMenu({ developerMenuRevealed, isMultiContext }) ? (
            <>
              <DropdownMenuSeparator />
              <WorktreeDeveloperMenu worktreeId={worktree.id} disabled={isDeleting} />
            </>
          ) : null}
        </AgentRowAwareMenuContent>
      </DropdownMenu>
      <WorktreeContextMenuOverlays model={model} />
    </div>
  )
}

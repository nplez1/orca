import type { TaskPageGroups } from '../task-page-groups'
import { RailPageScroll } from '@/components/rail-page/RailPage'
import { LoaderCircle } from 'lucide-react'
import { JiraIcon } from '@/components/icons/JiraIcon'
import { useTranslate } from '@/i18n/use-translate'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/class-names'
import { TaskPageJiraListPaginationFooter } from './task-page-jira-list-pagination-footer'
import { jiraListGridStyle } from './listing/jira-list-columns'
import { JiraListColumnsMenu } from './listing/jira-list-columns-menu'
import { TaskPageJiraSortControls } from './listing/task-page-jira-sort-controls'
import { TaskPageJiraErrorBanner } from './listing/task-page-jira-error-banner'
import { TaskPageJiraTextFallbackNotice } from './listing/task-page-jira-text-fallback-notice'
import { TaskPageJiraIssueList } from '@/components/task-page/jira/listing/task-page-jira-issue-list'
import { TaskPageJiraBoardView } from '@/components/task-page/jira/boards/task-page-jira-board-view'
import { TaskPageJiraViewControls } from '@/components/task-page/jira/task-page-jira-view-controls'
import { formatRelativeTime } from '../task-page-source-context'
import { getJiraStatusTone } from '@/components/task-page/jira/listing/task-page-jira-status-tone'
import JiraIssueWorkspace from '@/components/task-page/jira/issue-workspace/JiraIssueWorkspace'
import { TaskPageLinearContent, type TaskPageLinearContentGroups } from '../linear/Content'
import {
  ipcOrRuntimeTargetForHostId,
  runtimeTargetEnvironmentId
} from '@/runtime/rpc/targets/runtime-client-target'
import { openJiraIssueWorkspace } from '@/lib/jira-issue-workspace-open'
import { TaskPageJiraBoard } from './Board'
import { TaskPageJiraBoardUnavailableNotice } from './BoardUnavailableNotice'
import { useJiraBoardMode } from './use-jira-board-mode'
import { useEnvironmentRuntimeContextKey } from '@/runtime/hosts/observations/provider-runtime-context'
import { getJiraBoardColumnOrderScopeKey } from './boards/task-page-jira-board-column-order'
export function TaskPageJiraContent({
  groups
}: {
  groups: Pick<
    TaskPageGroups,
    'jiraDetail' | 'jiraSearch' | 'jiraView' | 'jiraLoad' | 'jiraListing'
  > &
    TaskPageLinearContentGroups
}): React.JSX.Element | null {
  const t = useTranslate()
  const { jiraStatus, jiraStatusReady, jiraConnected } = groups.providerStatus
  const { selectedJiraSiteId } = groups.accountScope
  const { hideTaskSource } = groups.listOptions
  const { taskSource } = groups.sourceState
  const { jiraTaskSourceContext, jiraTaskSourceScopeKey, accountBackedTaskSourceHostId } =
    groups.sourceHosts
  const { selectedJiraIssue, openJiraDetailPage } = groups.jiraDetail
  const { closeTaskDetailPage } = groups.detailPage
  const { jiraHasWorkspace, jiraSearchInput, jiraCurrentSprint, setJiraCurrentSprint } =
    groups.jiraSearch
  const {
    jiraOrderBy,
    jiraOrderDirection,
    handleJiraSort,
    jiraColumnIds,
    jiraColumns,
    toggleJiraColumn,
    jiraViewMode,
    setJiraViewMode
  } = groups.jiraView
  const {
    jiraIssues,
    jiraLoading,
    jiraError,
    jiraErrorDetailsOpen,
    setJiraErrorDetailsOpen,
    jiraJqlRejection,
    setJiraRefreshNonce,
    jiraListPage,
    jiraListLoadingMore,
    jiraListLoadMoreError,
    loadMoreJiraListPage
  } = groups.jiraLoad
  const {
    getJiraIssueWorkspaces,
    displayedJiraIssues,
    displayedJiraStatusOrder,
    displayedJiraProjectScope,
    sortedJiraIssues
  } = groups.jiraListing
  const { setJiraConnectOpen } = groups.connectDialogs
  const { handleUseJiraItem, handleOpenOrUseJiraItem, jiraIssueAttachmentIndex } =
    groups.composerActions
  const boardModel = {
    accountBackedTaskSourceHostId,
    jiraTaskSourceContext,
    jiraStatus,
    jiraIssueAttachmentIndex,
    selectedJiraIssue,
    openJiraDetailPage,
    handleOpenOrUseJiraItem,
    handleUseJiraItem,
    getJiraIssueWorkspaces
  }
  const boardMode = useJiraBoardMode(groups)
  const boardTarget = ipcOrRuntimeTargetForHostId(
    jiraTaskSourceContext?.hostId ?? accountBackedTaskSourceHostId
  )
  const boardTargetContextKey = useEnvironmentRuntimeContextKey(
    boardTarget ? runtimeTargetEnvironmentId(boardTarget) : null
  )
  const boardScopeKey = JSON.stringify([
    jiraTaskSourceScopeKey,
    boardTarget ? boardTargetContextKey : null
  ])
  // Why two board surfaces: the configured agile board (its own columns, and drops
  // that transition) is what `jiraBoardViewMode` picks, while `jiraViewMode` picks
  // the ad-hoc status board over the current result set. Both are kept deliberately;
  // unifying them is a named follow-up in local/sync/convergence-ledger.md.
  if (taskSource === 'jira' && jiraStatusReady && jiraConnected && boardMode.activeBoard) {
    const board = boardMode.activeBoard
    return (
      <>
        <TaskPageJiraBoard
          key={`${board.siteId}:${board.boardId}`}
          model={boardModel}
          selection={board}
          onUseIssueList={boardMode.showIssueList}
          onBoardUnavailable={boardMode.reportRuntimeBoardUnavailable}
          onIssueMoved={boardMode.notifyIssueMoved}
          refreshSignal={boardMode.boardRefreshSignal}
        />
        <JiraIssueWorkspace
          issue={selectedJiraIssue}
          onClose={closeTaskDetailPage}
          {...boardMode.workspaceProps}
        />
      </>
    )
  }
  return taskSource === 'jira' ? (
    !jiraStatusReady ? (
      <div className="mt-4 flex items-center justify-center py-14">
        <LoaderCircle className="size-5 animate-spin text-muted-foreground" />
      </div>
    ) : !jiraConnected ? (
      <div className="mt-4 flex flex-col items-center justify-center rounded-md border border-border/50 bg-muted/50 px-6 py-14 text-center shadow-sm">
        <JiraIcon className="mb-4 size-8 text-muted-foreground/60" />
        <p className="text-base font-medium text-foreground">
          {t('auto.components.TaskPage.a150c59da7', 'Connect your Jira site')}
        </p>
        <p className="mt-2 max-w-sm text-sm text-muted-foreground">
          {t(
            'auto.components.TaskPage.b518ae6307',
            'Browse, edit, create, and start work from Jira issues directly from here.'
          )}
        </p>
        <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
          <Button onClick={() => setJiraConnectOpen(true)}>
            {t('auto.components.TaskPage.83bce6be5c', 'Connect Jira')}
          </Button>
          <Button variant="outline" onClick={() => hideTaskSource('jira', 'Jira')}>
            {t('auto.components.TaskPage.e7115334aa', 'Hide Jira')}
          </Button>
        </div>
      </div>
    ) : (
      <div
        style={jiraListGridStyle(jiraColumns)}
        className="@container flex min-h-0 max-h-full flex-col overflow-hidden bg-background"
      >
        {boardMode.configuredBoard && boardMode.runtimeBoardUnavailable ? (
          <TaskPageJiraBoardUnavailableNotice onRetry={boardMode.retryBoard} />
        ) : null}
        <div className="flex min-h-10 flex-none flex-wrap items-center justify-between gap-3 border-b border-border/50 bg-muted/35 px-(--rail-page-gutter) py-1">
          <div className="min-w-0 text-2xs font-medium uppercase tracking-[0.12em] text-muted-foreground">
            {t('auto.components.TaskPage.63b2abd3aa', 'Jira issues')}
          </div>
          <TaskPageJiraViewControls
            mode={jiraViewMode}
            onModeChange={setJiraViewMode}
            currentSprint={jiraCurrentSprint}
            onCurrentSprintChange={setJiraCurrentSprint}
            sprintDisabled={jiraHasWorkspace}
          />
          <div className="flex shrink-0 items-center gap-2 text-2xs text-muted-foreground">
            <span>
              {jiraListPage?.hasMore
                ? jiraListPage.total !== null
                  ? t(
                      'auto.components.TaskPage.jiraListShownOfTotal',
                      'Showing {{count}} of {{total}}',
                      { count: displayedJiraIssues.length, total: jiraListPage.total }
                    )
                  : t(
                      'auto.components.TaskPage.jiraListMoreAvailable',
                      '{{count}} shown · more available',
                      { count: displayedJiraIssues.length }
                    )
                : t('auto.components.TaskPage.shownCount', '{{count}} shown', {
                    count: displayedJiraIssues.length,
                    defaultValue_one: '{{count}} shown'
                  })}
            </span>
            {jiraViewMode === 'list' ? (
              <JiraListColumnsMenu ids={jiraColumnIds} onToggle={toggleJiraColumn} />
            ) : null}
          </div>
        </div>

        {boardMode.configuredBoard && !boardMode.runtimeBoardUnavailable ? (
          <div className="flex justify-end border-b border-border/50 px-(--rail-page-gutter) py-1.5">
            <Button type="button" variant="ghost" size="xs" onClick={boardMode.showBoard}>
              {t('auto.components.TaskPage.jiraReturnToBoard', 'Return to board')}
            </Button>
          </div>
        ) : null}

        <RailPageScroll
          className={cn(
            'min-h-0 flex-1 overflow-auto scrollbar-sleek',
            // The board is capped at the visible height, so its horizontal scrollbar stays on screen.
            jiraViewMode === 'board' && 'flex flex-col'
          )}
        >
          {jiraViewMode === 'list' ? (
            <TaskPageJiraSortControls
              columns={jiraColumns}
              direction={jiraOrderDirection}
              onSort={handleJiraSort}
              orderBy={jiraOrderBy}
            />
          ) : null}

          {jiraStatus.credentialError ? (
            <div className="border-b border-border px-4 py-4 text-sm text-destructive">
              {jiraStatus.credentialError}
            </div>
          ) : null}
          {!jiraStatus.credentialError && jiraError ? (
            <TaskPageJiraErrorBanner
              error={jiraError}
              open={jiraErrorDetailsOpen}
              onOpenChange={setJiraErrorDetailsOpen}
            />
          ) : null}
          <TaskPageJiraTextFallbackNotice
            rejection={jiraStatus.credentialError ? null : jiraJqlRejection}
          />

          {jiraLoading && jiraIssues.length === 0 ? (
            <div className="divide-y divide-border/50">
              {Array.from({
                length: 6
              }).map((_, i) => (
                <div key={i} className="px-(--rail-page-gutter) py-3">
                  <div className="h-4 w-4/5 animate-pulse rounded bg-muted/70" />
                  <div className="mt-2 h-3 w-3/5 animate-pulse rounded bg-muted/60" />
                </div>
              ))}
            </div>
          ) : null}

          {!jiraLoading &&
          displayedJiraIssues.length === 0 &&
          !jiraError &&
          !jiraStatus.credentialError ? (
            <div className="px-4 py-10 text-center">
              <p className="text-sm font-medium text-foreground">
                {t('auto.components.TaskPage.eba87f2edb', 'No Jira issues found')}
              </p>
              <p className="mt-2 text-sm text-muted-foreground">
                {jiraHasWorkspace
                  ? t(
                      'jira.workspace.empty',
                      'Link a Jira issue to a workspace, or choose another view.'
                    )
                  : jiraSearchInput
                    ? t('auto.components.TaskPage.f51e254d35', 'Try different search terms or JQL.')
                    : t(
                        'auto.components.TaskPage.94d900518d',
                        'No issues match the selected preset.'
                      )}
              </p>
            </div>
          ) : null}

          {jiraViewMode === 'board' ? (
            <TaskPageJiraBoardView
              key={`${boardScopeKey}:${selectedJiraSiteId}`}
              issues={sortedJiraIssues}
              statusOrder={displayedJiraStatusOrder}
              selectedIssue={selectedJiraIssue}
              sourceContext={jiraTaskSourceContext}
              target={boardTarget}
              scopeKey={boardScopeKey}
              columnOrderScopeKey={getJiraBoardColumnOrderScopeKey(
                jiraTaskSourceContext,
                boardTarget,
                displayedJiraProjectScope
              )}
              onOpenIssue={openJiraDetailPage}
              onStartWorkspace={handleUseJiraItem}
              showSiteContext={selectedJiraSiteId === 'all'}
              loading={jiraLoading}
              onRefresh={() => setJiraRefreshNonce((value) => value + 1)}
            />
          ) : (
            <TaskPageJiraIssueList
              getIssueWorkspaces={getJiraIssueWorkspaces}
              onOpenWorkspace={openJiraIssueWorkspace}
              columns={jiraColumns}
              formatUpdatedAt={formatRelativeTime}
              getStatusTone={getJiraStatusTone}
              issues={sortedJiraIssues}
              onOpenIssue={openJiraDetailPage}
              onStartWorkspace={handleUseJiraItem}
              selectedIssue={selectedJiraIssue}
              showSiteContext={selectedJiraSiteId === 'all'}
              statusDirection={jiraOrderBy === 'status' ? jiraOrderDirection : 'asc'}
              statusOrder={displayedJiraStatusOrder}
              issueWorkspaceAttachmentIndex={jiraIssueAttachmentIndex}
              onOpenOrStartWorkspace={handleOpenOrUseJiraItem}
              sourceContext={jiraTaskSourceContext}
            />
          )}
          {jiraHasWorkspace ? null : (
            <TaskPageJiraListPaginationFooter
              page={jiraListPage}
              shownCount={displayedJiraIssues.length}
              loadingMore={jiraListLoadingMore}
              error={jiraListLoadMoreError}
              onLoadMore={() => void loadMoreJiraListPage?.()}
            />
          )}
        </RailPageScroll>
        <JiraIssueWorkspace
          issue={selectedJiraIssue}
          onClose={closeTaskDetailPage}
          {...boardMode.workspaceProps}
        />
      </div>
    )
  ) : (
    <TaskPageLinearContent groups={groups} />
  )
}

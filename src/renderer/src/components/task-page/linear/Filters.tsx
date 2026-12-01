import type { TaskPageComposerActionsModel } from '../use-task-page-composer-actions'
import { useTranslate } from '@/i18n/use-translate'
import { cn } from '@/lib/class-names'
import { Tooltip, TooltipTrigger, TooltipContent } from '@/components/ui/tooltip'
import { Button } from '@/components/ui/button'
import { useAppStore } from '@/store/index'
import { Plus, LoaderCircle, RefreshCw, Search, X } from 'lucide-react'
import LinearIssueAttributeFilterDropdowns from '@/components/task-page/linear/filters/linear-issue-attribute-filter-dropdowns'
import { Input } from '@/components/ui/input'
import { defaultScopeHost } from '@/runtime/hosts/selection/default-creation-host'
import { shouldSuppressEnterSubmit } from '@/lib/workspace/creation/new-workspace-enter-guard'
export function TaskPageLinearFilters({
  model
}: {
  model: TaskPageComposerActionsModel
}): React.JSX.Element | null {
  const t = useTranslate()
  const {
    settings,
    setTaskResumeState,
    linearModeOptions,
    linearTaskSourceContext,
    linearMode,
    linearLoading,
    linearSearchInput,
    setLinearSearchInput,
    setAppliedLinearSearch,
    linearAttributeFilterWorkspaceId,
    linearAttributeFilter,
    setLinearRefreshNonce,
    linearTeamsError,
    retryLinearTeams,
    linearProjectSearchInput,
    setLinearProjectSearchInput,
    setAppliedLinearProjectSearch,
    linearProjectsLoading,
    selectedLinearProject,
    linearProjectDetailLoading,
    linearCustomViewsLoading,
    linearCustomViewContentsLoading,
    selectLinearMode,
    availableTeams,
    linearTeamSelection,
    linearTeamOptions,
    linearAttributePrimaryTeam,
    applyLinearAttributeFilter,
    showLinearAttributeFilters,
    setNewLinearProjectOpen,
    setNewLinearProjectName,
    setNewLinearProjectDescription,
    setNewLinearProjectContent,
    setNewLinearProjectTeamId,
    setNewLinearProjectLeadId,
    setNewLinearProjectMemberIds,
    setNewLinearProjectLabelIds,
    setNewLinearProjectPriority,
    setNewLinearProjectStartDate,
    setNewLinearProjectTargetDate,
    setNewLinearIssueOpen,
    setNewLinearIssueTitle,
    setNewLinearIssueBody,
    setNewLinearIssueTeamId,
    setNewLinearIssueProjectId
  } = model
  const linearNewItemDisabled = availableTeams.length === 0
  const newLinearItemLabel =
    linearTeamsError && availableTeams.length === 0
      ? t(
          'auto.components.TaskPage.linearTeamsLoadFailedTooltip',
          "Couldn't load Linear teams — retry"
        )
      : linearMode === 'projects' && !selectedLinearProject
        ? t('auto.components.TaskPage.1361275ec3', 'New Linear project')
        : t('auto.components.TaskPage.3feb524d42', 'New Linear issue')
  return (
    <div
      className="min-w-0 rounded-md rounded-b-none border border-border/50 bg-muted/50 px-3 pt-2 pb-0 shadow-sm"
      data-contextual-tour-target="tasks-search-presets"
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
        <div
          className="flex items-center gap-1 text-xs"
          role="group"
          aria-label={t('auto.components.TaskPage.0cbf7e5cf3', 'Linear task mode')}
        >
          {linearModeOptions.map((mode) => {
            const active = linearMode === mode.id
            const buttonClassName = cn(
              'rounded-md border px-2 py-1 text-xs transition',
              active
                ? 'border-border/50 bg-foreground/90 text-background'
                : 'border-border/50 bg-transparent text-foreground hover:bg-muted/50'
            )
            if (mode.id === 'in-orca') {
              return (
                <Tooltip key={mode.id}>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      aria-pressed={active}
                      onClick={() => selectLinearMode(mode.id)}
                      className={buttonClassName}
                    >
                      {mode.label}
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="bottom" sideOffset={6}>
                    {t(
                      'auto.components.TaskPage.linearModeHasWorktreeTooltip',
                      'Linear tickets linked to an Orca workspace'
                    )}
                  </TooltipContent>
                </Tooltip>
              )
            }
            return (
              <button
                key={mode.id}
                type="button"
                aria-pressed={active}
                onClick={() => selectLinearMode(mode.id)}
                className={buttonClassName}
              >
                {mode.label}
              </button>
            )
          })}
        </div>
        <div
          className="flex shrink-0 items-center gap-2"
          data-contextual-tour-target="tasks-actions"
        >
          <Tooltip>
            <TooltipTrigger asChild>
              <span
                className="inline-flex"
                tabIndex={linearNewItemDisabled ? 0 : -1}
                aria-label={linearNewItemDisabled ? newLinearItemLabel : undefined}
              >
                <Button
                  variant="outline"
                  size="icon"
                  onClick={() => {
                    if (linearMode === 'projects' && !selectedLinearProject) {
                      // Why: restore dismissed typed text (accidental dismissal recoverable); pickers keep their fresh open-time defaults.
                      const draft = useAppStore.getState().newLinearProjectDraft
                      setNewLinearProjectName(draft?.name ?? '')
                      setNewLinearProjectDescription(draft?.description ?? '')
                      setNewLinearProjectContent(draft?.content ?? '')
                      setNewLinearProjectTeamId(availableTeams[0]?.id ?? null)
                      setNewLinearProjectLeadId(null)
                      setNewLinearProjectMemberIds([])
                      setNewLinearProjectLabelIds([])
                      setNewLinearProjectPriority(0)
                      setNewLinearProjectStartDate('')
                      setNewLinearProjectTargetDate('')
                      setNewLinearProjectOpen(true)
                      return
                    }
                    // Why: restore dismissed typed text (accidental dismissal recoverable); pickers keep their fresh open-time defaults.
                    const issueDraft = useAppStore.getState().newLinearIssueDraft
                    setNewLinearIssueTitle(issueDraft?.title ?? '')
                    setNewLinearIssueBody(issueDraft?.body ?? '')
                    const projectTeamId =
                      selectedLinearProject?.teams?.[0]?.id ??
                      availableTeams.find(
                        (team) => team.workspaceId === selectedLinearProject?.workspaceId
                      )?.id
                    setNewLinearIssueTeamId(projectTeamId ?? availableTeams[0]?.id ?? null)
                    setNewLinearIssueProjectId(selectedLinearProject?.id ?? null)
                    setNewLinearIssueOpen(true)
                  }}
                  disabled={linearNewItemDisabled}
                  aria-label={newLinearItemLabel}
                  className="size-8 border-border/50 bg-transparent hover:bg-muted/50 backdrop-blur-md supports-[backdrop-filter]:bg-transparent"
                >
                  <Plus className="size-4" />
                </Button>
              </span>
            </TooltipTrigger>
            <TooltipContent side="bottom" sideOffset={6}>
              {newLinearItemLabel}
            </TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="outline"
                size="icon"
                onClick={() => {
                  setLinearRefreshNonce((n) => n + 1)
                  retryLinearTeams()
                }}
                disabled={
                  linearMode === 'issues' || linearMode === 'in-orca'
                    ? linearLoading
                    : linearMode === 'projects'
                      ? linearProjectsLoading || linearProjectDetailLoading
                      : linearCustomViewsLoading || linearCustomViewContentsLoading
                }
                aria-label={t('auto.components.TaskPage.8964184a8b', 'Refresh Linear')}
                className="size-8 border-border/50 bg-transparent hover:bg-muted/50 backdrop-blur-md supports-[backdrop-filter]:bg-transparent"
              >
                {(linearMode === 'issues' || linearMode === 'in-orca') && linearLoading ? (
                  <LoaderCircle className="size-4 animate-spin" />
                ) : linearMode === 'projects' &&
                  (linearProjectsLoading || linearProjectDetailLoading) ? (
                  <LoaderCircle className="size-4 animate-spin" />
                ) : linearMode === 'views' &&
                  (linearCustomViewsLoading || linearCustomViewContentsLoading) ? (
                  <LoaderCircle className="size-4 animate-spin" />
                ) : (
                  <RefreshCw className="size-4" />
                )}
              </Button>
            </TooltipTrigger>
            <TooltipContent side="bottom" sideOffset={6}>
              {t('auto.components.TaskPage.8964184a8b', 'Refresh Linear')}
            </TooltipContent>
          </Tooltip>
        </div>
      </div>

      {linearTeamsError ? (
        <div
          role="alert"
          className="mt-2 flex flex-wrap items-center gap-2 text-xs text-destructive"
        >
          <span>
            {t('auto.components.TaskPage.linearTeamsLoadFailed', "Couldn't load Linear teams.")}
          </span>
          <Button type="button" variant="ghost" size="xs" onClick={retryLinearTeams}>
            {t('auto.components.TaskPage.0bfbf62f75', 'Retry')}
          </Button>
        </div>
      ) : null}

      {linearMode === 'issues' || linearMode === 'in-orca' ? (
        <div className="mt-3 flex min-w-0 items-center gap-2">
          {showLinearAttributeFilters ? (
            <LinearIssueAttributeFilterDropdowns
              enabled={showLinearAttributeFilters}
              value={linearAttributeFilter}
              onChange={applyLinearAttributeFilter}
              workspaceId={linearAttributeFilterWorkspaceId}
              primaryTeam={linearAttributePrimaryTeam}
              selectedTeamIds={[...linearTeamSelection]}
              availableTeams={linearTeamOptions}
              teamsSettled={availableTeams.length > 0}
              settings={linearTaskSourceContext ?? defaultScopeHost(settings)}
              render={(filter, pills) => (
                <>
                  {filter}
                  {pills}
                </>
              )}
            />
          ) : null}
          <div className="relative min-w-0 flex-1 basis-64">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={linearSearchInput}
              onChange={(e) => setLinearSearchInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  if (
                    shouldSuppressEnterSubmit(
                      {
                        isComposing: e.nativeEvent.isComposing,
                        shiftKey: e.shiftKey
                      },
                      false
                    )
                  ) {
                    return
                  }
                  e.preventDefault()
                  const trimmed = linearSearchInput.trim()
                  setLinearSearchInput(trimmed)
                  setAppliedLinearSearch(trimmed)
                  setTaskResumeState({
                    linearQuery: trimmed,
                    linearMode: linearMode === 'in-orca' ? 'in-orca' : 'issues'
                  })
                  if (linearMode !== 'in-orca') {
                    setLinearRefreshNonce((n) => n + 1)
                  }
                }
              }}
              placeholder={
                linearMode === 'in-orca'
                  ? t(
                      'auto.components.TaskPage.linearHasWorktreeSearchPlaceholder',
                      'Filter issues linked to an Orca workspace...'
                    )
                  : t('auto.components.TaskPage.eec0c5c079', 'Search Linear issues...')
              }
              className="h-8 rounded-md border-border/50 bg-background pl-8 pr-8 text-xs"
            />
            {linearSearchInput ? (
              <button
                type="button"
                aria-label={t('auto.components.TaskPage.b797bdd7c3', 'Clear search')}
                onClick={() => {
                  setLinearSearchInput('')
                  setAppliedLinearSearch('')
                  setTaskResumeState({
                    linearQuery: '',
                    linearMode: linearMode === 'in-orca' ? 'in-orca' : 'issues'
                  })
                  if (linearMode !== 'in-orca') {
                    setLinearRefreshNonce((n) => n + 1)
                  }
                }}
                className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground transition hover:text-foreground"
              >
                <X className="size-4" />
              </button>
            ) : null}
          </div>
        </div>
      ) : linearMode === 'projects' && !selectedLinearProject ? (
        <div className="mt-3 flex min-w-0 items-center gap-3">
          <div className="relative min-w-0 flex-1 basis-64">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={linearProjectSearchInput}
              onChange={(e) => setLinearProjectSearchInput(e.target.value)}
              placeholder={t('auto.components.TaskPage.0b65d3fb2c', 'Search Linear projects...')}
              className="h-8 rounded-md border-border/50 bg-background pl-8 pr-8 text-xs"
            />
            {linearProjectSearchInput ? (
              <button
                type="button"
                aria-label={t('auto.components.TaskPage.b797bdd7c3', 'Clear search')}
                onClick={() => {
                  setLinearProjectSearchInput('')
                  setAppliedLinearProjectSearch('')
                  setLinearRefreshNonce((n) => n + 1)
                }}
                className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground transition hover:text-foreground"
              >
                <X className="size-4" />
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  )
}

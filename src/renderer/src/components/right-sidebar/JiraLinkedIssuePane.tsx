import { useCallback, useEffect, useState } from 'react'
import CommentMarkdown from '@/components/comment-markdown/CommentMarkdown'
import { JiraIcon } from '@/components/icons/JiraIcon'
import { useJiraIssueWorkspaceDetail } from '@/components/jira-issue-workspace-detail-state'
import { JiraIssueCommentComposer } from '@/components/task-page/jira/issue-workspace/jira-issue-workspace-content'
import { jiraSearchUsers } from '../../runtime/jira/runtime-jira-client'
import type { RuntimeJiraSettings } from '@/runtime/jira/runtime-jira-target'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { TaskPageJiraPriorityBadge } from '@/components/task-page-jira-priority-badge'
import { useAppStoreKey } from '@/store/use-app-store-keys'
import type { JiraComment, JiraIssue, JiraUser } from '../../../../shared/jira/jira-types'
import type { TaskSourceContext } from '../../../../shared/work-items/task-source-context'
import { translate } from '@/i18n/i18n'
import { useTranslate } from '@/i18n/use-translate'
import { IssueAssigneeCombobox, type IssueAssigneeOption } from './IssueAssigneeCombobox'
import { IssueCommentThread, type IssueCommentView } from './IssueCommentThread'
import { IssuePaneHeader } from './IssuePaneHeader'
import type { IssuePaneIssueSwitcherProps } from './IssuePaneIssueSwitcher'
import { IssuePaneMessage } from './IssuePaneMessage'
import { IssuePanePropertyRow } from './IssuePanePropertyRow'
import { JiraEditFieldsRow } from './JiraEditFieldsRow'
import { JiraStatusRow } from './jira-status-row'
import { JiraStoryPointsRow } from './jira-story-points-row'
import { useLinkedIssuePaneActions } from './use-linked-issue-pane-actions'
import type { SupportedWorkspaceLinkedIssue } from './workspace-linked-issue'

type JiraLinked = Extract<SupportedWorkspaceLinkedIssue, { provider: 'jira' }>

/** The site a linked workspace already records, for the first hydrate. */
function fetchJiraSiteId(sourceContext: TaskSourceContext | null): string | null {
  const identity = sourceContext?.provider === 'jira' ? sourceContext.providerIdentity : null
  return identity?.provider === 'jira' ? (identity.siteId ?? null) : null
}

function jiraUserOption(user: JiraUser): IssueAssigneeOption {
  return { id: user.accountId, label: user.displayName, avatarUrl: user.avatarUrl }
}

function jiraCommentView(comment: JiraComment): IssueCommentView {
  return {
    id: comment.id,
    authorName:
      comment.user?.displayName ??
      translate('auto.components.right.sidebar.IssueComments.unknownAuthor', 'Unknown'),
    authorAvatarUrl: comment.user?.avatarUrl,
    createdAt: comment.createdAt,
    body: comment.body
  }
}

/** Jira issue detail for the pane: a compact vertical property list built for
 *  the narrow sidebar, reusing the Task view's Jira hydration hook. */
export function JiraLinkedIssuePane({
  linkedIssue,
  sourceContext,
  issueSwitcher
}: {
  linkedIssue: JiraLinked
  /** The issue's provider account: the host the workspace's creation-time task came from, else the
   *  workspace's own host. Never the Active Server, so one source drives every read, write and
   *  cache patch this pane owns. */
  sourceContext: TaskSourceContext
  issueSwitcher?: IssuePaneIssueSwitcherProps
}): React.JSX.Element {
  const t = useTranslate()
  const viewerAccountId = useAppStoreKey(
    'jiraStatus',
    (jiraStatus) => jiraStatus.viewer?.accountId ?? null
  )
  const linkActions = useLinkedIssuePaneActions(linkedIssue)
  const providerSettings: RuntimeJiraSettings = sourceContext
  const detail = useJiraIssueWorkspaceDetail({
    issue: null,
    // Why: the workspace persists only the issue key; the hook hydrates the rest.
    fetchKey: linkedIssue.key,
    // Why: the link's own site, not the host's currently selected one — a workspace
    // linked to another site would otherwise read back nothing for a valid key.
    fetchSiteId: fetchJiraSiteId(sourceContext),
    providerSettings,
    sourceContext
  })
  const displayed = detail.displayed
  const siteId = displayed?.siteId ?? undefined
  const searchAssignees = useCallback(
    (query: string): Promise<IssueAssigneeOption[]> =>
      jiraSearchUsers(providerSettings, query, siteId).then((users) => users.map(jiraUserOption)),
    [providerSettings, siteId]
  )

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <IssuePaneHeader
        provider="jira"
        identifier={displayed?.key ?? linkedIssue.key}
        title={displayed?.title ?? linkedIssue.title ?? ''}
        openUrl={displayed?.url ?? linkedIssue.url}
        titleLoading={!displayed && detail.issueLoading}
        titleSaving={detail.pendingField === 'title'}
        refreshing={detail.refreshing}
        onRefresh={() => (displayed ? void detail.refresh() : detail.reload())}
        onOpenIssue={linkActions.openIssue}
        onUnlinkIssue={linkActions.unlinkIssue}
        onLinkAnotherIssue={linkActions.linkAnotherIssue}
        linkActionsDisabledReason={linkActions.linkActionsDisabledReason}
        issueSwitcher={issueSwitcher}
        onTitleCommit={
          displayed ? (title) => void detail.mutateIssue('title', { title }, { title }) : undefined
        }
      />

      {!displayed ? (
        detail.issueLoading ? (
          <IssuePaneMessage kind="loading" />
        ) : (
          <IssuePaneMessage
            kind="unavailable"
            providerLabel="Jira"
            onRetry={() => detail.reload()}
          />
        )
      ) : (
        <>
          <div className="min-h-0 flex-1 overflow-y-auto scrollbar-sleek">
            <div className="space-y-0.5 p-2">
              <JiraStatusRow
                issue={displayed}
                transitions={detail.transitions}
                pending={detail.pendingField === 'transition'}
                providerSettings={providerSettings}
                onTransition={async (updates, transition) => {
                  const result = await detail.mutateIssue(
                    'transition',
                    updates,
                    { status: transition.to },
                    { reportsInline: true }
                  )
                  if (result.ok) {
                    return { ok: true }
                  }
                  return {
                    ok: false,
                    error: result.error,
                    ...(result.fieldErrors ? { fieldErrors: result.fieldErrors } : {}),
                    ...(result.errorMessages ? { errorMessages: result.errorMessages } : {})
                  }
                }}
              />
              <IssueAssigneeCombobox
                label={t('auto.components.right.sidebar.IssueAssignee.label', 'Assignee')}
                roster={detail.users.map(jiraUserOption)}
                rosterError={detail.usersError}
                selected={displayed.assignee ? [jiraUserOption(displayed.assignee)] : []}
                isSelf={viewerAccountId ? (option) => option.id === viewerAccountId : undefined}
                search={searchAssignees}
                pending={detail.pendingField === 'assignee'}
                onSelect={(option) =>
                  void detail.mutateIssue(
                    'assignee',
                    { assigneeAccountId: option.id },
                    {
                      assignee: {
                        accountId: option.id,
                        displayName: option.label,
                        avatarUrl: option.avatarUrl ?? undefined
                      }
                    }
                  )
                }
                onUnassign={() =>
                  void detail.mutateIssue(
                    'assignee',
                    { assigneeAccountId: null },
                    { assignee: undefined }
                  )
                }
              />
              <JiraPriorityRow displayed={displayed} detail={detail} />
              <JiraStoryPointsRow
                displayed={displayed}
                editFields={detail.editFields}
                pendingField={detail.pendingField}
                mutateIssue={detail.mutateIssue}
              />
              <JiraLabelsRow displayed={displayed} detail={detail} />
              <JiraEditFieldsRow
                issue={displayed}
                fields={detail.editFields}
                loading={detail.editFieldsLoading}
                error={detail.editFieldsError}
                onRetry={detail.reloadEditFields}
                pending={detail.pendingField === 'fields'}
                providerSettings={providerSettings}
                onSubmit={detail.submitIssueFields}
              />
            </div>

            <section className="border-t border-border/40 p-3">
              <div className="mb-2 flex items-center gap-2">
                <JiraIcon className="size-3 shrink-0 text-muted-foreground" />
                <span className="text-xs font-medium text-foreground">
                  {displayed.issueType.name}
                </span>
                <span className="min-w-0 truncate text-xs text-muted-foreground">
                  {displayed.project.key}
                </span>
              </div>
              {displayed.description?.trim() ? (
                <CommentMarkdown
                  content={displayed.description}
                  variant="document"
                  className="text-[13px] leading-relaxed"
                />
              ) : (
                <p className="text-xs italic text-muted-foreground">
                  {t('auto.components.JiraIssueWorkspace.c4889a47e4', 'No description provided.')}
                </p>
              )}
            </section>

            <section className="border-t border-border/40 p-3">
              <IssueCommentThread
                comments={detail.comments.map(jiraCommentView)}
                loading={detail.commentsLoading}
                error={detail.commentsError}
                onRetry={detail.retryComments}
              />
            </section>
          </div>
          <JiraIssueCommentComposer
            commentDraft={detail.commentDraft}
            setCommentDraft={detail.setCommentDraft}
            commentSubmitting={detail.commentSubmitting}
            canSubmitComment={detail.canSubmitComment}
            handleSubmitComment={() => void detail.handleSubmitComment()}
          />
        </>
      )}
    </div>
  )
}

type JiraDetail = ReturnType<typeof useJiraIssueWorkspaceDetail>

function JiraPriorityRow({
  displayed,
  detail
}: {
  displayed: JiraIssue
  detail: JiraDetail
}): React.JSX.Element {
  const t = useTranslate()
  const pending = detail.pendingField === 'priority'
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <IssuePanePropertyRow
          label={t('auto.components.right.sidebar.IssuePane.priority', 'Priority')}
          pending={pending}
          disabled={pending}
          value={
            displayed.priority?.name ? (
              <TaskPageJiraPriorityBadge priority={displayed.priority} />
            ) : (
              <span className="text-muted-foreground">
                {t('auto.components.JiraIssueWorkspace.51bed73f88', 'No priority')}
              </span>
            )
          }
        />
      </DropdownMenuTrigger>
      <DropdownMenuContent className="w-48" align="start">
        <DropdownMenuItem
          onSelect={() =>
            void detail.mutateIssue('priority', { priorityId: null }, { priority: undefined })
          }
        >
          {t('auto.components.JiraIssueWorkspace.51bed73f88', 'No priority')}
        </DropdownMenuItem>
        {detail.prioritiesError ? (
          <p className="px-2 py-1.5 text-2xs text-destructive">{detail.prioritiesError}</p>
        ) : (
          detail.priorities.map((priority) => (
            <DropdownMenuItem
              key={priority.id}
              onSelect={() =>
                void detail.mutateIssue('priority', { priorityId: priority.id }, { priority })
              }
            >
              <TaskPageJiraPriorityBadge priority={priority} />
            </DropdownMenuItem>
          ))
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function JiraLabelsRow({
  displayed,
  detail
}: {
  displayed: JiraIssue
  detail: JiraDetail
}): React.JSX.Element {
  const t = useTranslate()
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState(displayed.labels.join(', '))
  useEffect(() => {
    if (!open) {
      setDraft(displayed.labels.join(', '))
    }
  }, [displayed.labels, open])

  const save = (): void => {
    // Why the guard and not just a disabled button: Enter reaches `save` too, and the mutation queue
    // refuses while another field is saving — which used to close the popover and drop the edit with
    // no word about it. Staying open keeps the text where the person put it.
    if (detail.pendingField !== null) {
      return
    }
    const labels = draft
      .split(',')
      .map((label) => label.trim())
      .filter(Boolean)
    void detail.mutateIssue('labels', { labels }, { labels })
    setOpen(false)
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <IssuePanePropertyRow
          label={t('auto.components.right.sidebar.IssuePane.labels', 'Labels')}
          pending={detail.pendingField === 'labels'}
          value={
            displayed.labels.length > 0 ? (
              displayed.labels.join(', ')
            ) : (
              <span className="text-muted-foreground">
                {t('auto.components.right.sidebar.IssuePane.noLabels', 'None')}
              </span>
            )
          }
        />
      </PopoverTrigger>
      <PopoverContent className="w-64" align="start">
        <div className="p-2">
          <div className="flex gap-2">
            <Input
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                  event.preventDefault()
                  save()
                }
              }}
              placeholder={t('auto.components.JiraIssueWorkspace.0f3c07a901', 'backend, bug')}
              className="h-8 text-xs"
              autoFocus
            />
            <Button
              size="sm"
              variant="outline"
              onClick={save}
              // Why any pending field: the queue takes one mutation at a time and refuses the rest, so
              // a Save that cannot land must not look available.
              disabled={detail.pendingField !== null}
            >
              {t('auto.components.right.sidebar.IssuePane.save', 'Save')}
            </Button>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  )
}

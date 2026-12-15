import { taskProviderFailure } from '../../shared/work-items/task-provider-failure'
import type {
  JiraCommentBodyFormat,
  JiraCreateIssueArgs,
  JiraCreateIssueResult,
  JiraIssueUpdate,
  JiraMutationResult,
  JiraSite
} from '../../shared/jira/jira-types'
import { acquire, release } from './request-queue'
import { apiBasePath, jiraRequest, JiraApiError } from './authenticated-request'
import { clearToken, getClients, isAuthError } from './client'
import { JIRA_AGILE_API } from './jira-agile-api'
import { issueUrl, toBodyText, toCustomFieldValue } from './jira-issue-mapping'
import { markdownCommentBody } from './jira-comment-body'
import type { JiraRecord } from './jira-record-pages'
import {
  JIRA_WRITE_FETCH_TIMEOUT_MS,
  JIRA_WRITE_TIMEOUT_MESSAGE
} from '../../shared/jira/jira-write-deadline'
import { JiraRequestTimeoutError } from './jira-request-deadline'

/** Reported when a create's transport deadline fired: the issue may exist anyway. */
const JIRA_CREATE_TIMEOUT_MESSAGE =
  'Jira did not answer in time, so the issue may have been created. Check the project before retrying.'

/** The same for a comment, which a retry would post twice. */
const JIRA_COMMENT_TIMEOUT_MESSAGE =
  'Jira did not answer in time, so the comment may have been posted. Reload the issue before retrying.'

/** Cloud uses accountId; Server/DC uses username, stored in mapUser's accountId slot. */
export function userFieldRef(site: JiraSite, id: string | null): JiraRecord {
  return site.authType === 'server' ? { name: id } : { accountId: id }
}

/** User-picker fields require reference objects, including within arrays; Jira treats bare strings as missing. */
function toUserFieldValue(site: JiraSite, value: unknown): unknown {
  if (typeof value === 'string') {
    return userFieldRef(site, value)
  }
  if (Array.isArray(value)) {
    return value.map((member) => (typeof member === 'string' ? userFieldRef(site, member) : member))
  }
  return value
}

/**
 * Writes custom-field values into a Jira field map, shaping the keys named by
 * `userFieldKeys`. `null` clears a field and must reach Jira, so an update keeps
 * it; create cannot set null and skips it.
 */
function applyCustomFieldValues(
  site: JiraSite,
  target: JiraRecord,
  values: Record<string, unknown> | undefined,
  userFieldKeys: readonly string[] | undefined,
  textFieldKeys: readonly string[] | undefined,
  mode: 'create' | 'update'
): void {
  const userKeys = new Set(userFieldKeys ?? [])
  const textKeys = new Set(textFieldKeys ?? [])
  for (const [fieldKey, value] of Object.entries(values ?? {})) {
    if (!fieldKey || value === undefined) {
      continue
    }
    if (userKeys.has(fieldKey)) {
      target[fieldKey] = value === null || value === '' ? null : toUserFieldValue(site, value)
      continue
    }
    if (typeof value === 'string' && value.trim() && textKeys.has(fieldKey)) {
      // Why: REST v2 takes wiki/plain text and v3 takes ADF, and the renderer cannot
      // know the site; converting here also lets Markdown parse instead of arriving
      // as literal paragraphs.
      target[fieldKey] = markdownCommentBody(site, value)
      continue
    }
    if (value !== null && value !== '') {
      target[fieldKey] = mode === 'create' ? toCustomFieldValue(site, fieldKey, value) : value
    } else if (mode === 'update') {
      target[fieldKey] = value
    }
  }
}

/** Jira's own field-level rejections, so the UI can name the offending field. */
function describeUpdateFailure(error: unknown): JiraMutationResult {
  if (error instanceof JiraApiError) {
    return {
      ok: false,
      error: error.message,
      ...(error.fieldErrors ? { fieldErrors: error.fieldErrors } : {}),
      ...(error.errorMessages ? { errorMessages: error.errorMessages } : {})
    }
  }
  if (error instanceof Error) {
    return { ok: false, error: error.message }
  }
  return { ok: false, error: 'Failed to update issue.', errorCode: 'jira.updateFailed' }
}

/** The deadline's own abort, which says the write may still land: a plain failure
 *  would make the caller roll back a field Jira may have just saved. */
function isWriteDeadlineAbort(error: unknown, signal: AbortSignal): boolean {
  return (
    signal.aborted ||
    error instanceof JiraRequestTimeoutError ||
    (error instanceof Error && error.name === 'AbortError')
  )
}

/** Creates an issue, shaping the customFields keys named by `userFieldKeys`. */
export async function createIssue(args: JiraCreateIssueArgs): Promise<JiraCreateIssueResult> {
  const entry = (await getClients(args.siteId))[0]
  if (!entry) {
    return taskProviderFailure('jira.notConnected', 'Not connected to Jira.')
  }
  const title = args.title.trim()
  if (!title) {
    return taskProviderFailure('jira.titleRequired', 'Title is required.')
  }

  await acquire()
  try {
    const fields: JiraRecord = {
      project: { id: args.projectId },
      issuetype: { id: args.issueTypeId },
      summary: title
    }
    if (args.description?.trim()) {
      fields.description = await toBodyText(entry.site, args.description.trim())
    }
    applyCustomFieldValues(
      entry.site,
      fields,
      args.customFields,
      args.userFieldKeys,
      args.textFieldKeys,
      'create'
    )
    const created = await jiraRequest<{ id: string; key: string; self: string }>(
      entry,
      `${apiBasePath(entry.site)}/issue`,
      {
        method: 'POST',
        body: JSON.stringify({ fields })
      }
    )
    return { ok: true, id: created.id, key: created.key, url: issueUrl(entry.site, created.key) }
  } catch (error) {
    if (isAuthError(error)) {
      await clearToken(entry)
      throw error
    }
    if (error instanceof JiraRequestTimeoutError) {
      // Why no error code: a code makes the surface render its own "Failed to create
      // issue." copy, which reads as a safe retry — the one thing this is not.
      return { ok: false, error: JIRA_CREATE_TIMEOUT_MESSAGE }
    }
    return error instanceof Error
      ? { ok: false, error: error.message }
      : taskProviderFailure('jira.createFailed', 'Failed to create issue.')
  } finally {
    release()
  }
}

export async function updateIssue(
  key: string,
  updates: JiraIssueUpdate,
  siteId?: string | null
): Promise<JiraMutationResult> {
  const entry = (await getClients(siteId))[0]
  if (!entry) {
    return taskProviderFailure('jira.notConnected', 'Not connected to Jira.')
  }
  if (updates.labels && updates.labelOperations) {
    return taskProviderFailure('jira.labelsConflict', 'Pass labels or labelOperations, not both.')
  }
  await acquire()
  // Why: a hung connection (a VPN switch, a stalled proxy) otherwise holds this
  // request slot and the issue's mutation queue for the rest of the session.
  const writeSignal = AbortSignal.timeout(JIRA_WRITE_FETCH_TIMEOUT_MS)
  try {
    const fields: JiraRecord = {}
    if (updates.title !== undefined) {
      fields.summary = updates.title
    }
    if (updates.labels !== undefined) {
      fields.labels = updates.labels
    }
    if (updates.priorityId !== undefined) {
      fields.priority = updates.priorityId ? { id: updates.priorityId } : null
    }
    const issueBase = `${apiBasePath(entry.site)}/issue/${encodeURIComponent(key)}`
    applyCustomFieldValues(
      entry.site,
      fields,
      updates.customFields,
      updates.userFieldKeys,
      updates.textFieldKeys,
      'update'
    )
    const labelOperations: ({ add: string } | { remove: string })[] = [
      ...[...new Set(updates.labelOperations?.add ?? [])].map((add) => ({ add })),
      ...[...new Set(updates.labelOperations?.remove ?? [])].map((remove) => ({ remove }))
    ]
    if (Object.keys(fields).length > 0 || labelOperations.length > 0) {
      await jiraRequest(entry, issueBase, {
        method: 'PUT',
        signal: writeSignal,
        body: JSON.stringify({
          fields,
          ...(labelOperations.length ? { update: { labels: labelOperations } } : {})
        })
      })
    }
    if (updates.assigneeAccountId !== undefined) {
      const assigneeBody = userFieldRef(entry.site, updates.assigneeAccountId)
      await jiraRequest(entry, `${issueBase}/assignee`, {
        method: 'PUT',
        signal: writeSignal,
        body: JSON.stringify(assigneeBody)
      })
    }
    if (updates.transitionId) {
      const transitionFields: JiraRecord = {}
      applyCustomFieldValues(
        entry.site,
        transitionFields,
        updates.transitionFields,
        updates.transitionUserFieldKeys,
        updates.transitionTextFieldKeys,
        'update'
      )
      const transitionBody: JiraRecord = { transition: { id: updates.transitionId } }
      if (Object.keys(transitionFields).length > 0) {
        transitionBody.fields = transitionFields
      }
      if (updates.transitionComment?.trim()) {
        transitionBody.update = {
          comment: [
            { add: { body: await toBodyText(entry.site, updates.transitionComment.trim()) } }
          ]
        }
      }
      await jiraRequest(entry, `${issueBase}/transitions`, {
        method: 'POST',
        signal: writeSignal,
        body: JSON.stringify(transitionBody)
      })
    }
    if (updates.sprintId !== undefined) {
      // Why: sprint membership is board state, not an issue field — the Agile API
      // owns it, and the field-based equivalent needs a per-site custom field id.
      await jiraRequest(
        entry,
        updates.sprintId
          ? `${JIRA_AGILE_API}/sprint/${encodeURIComponent(updates.sprintId)}/issue`
          : `${JIRA_AGILE_API}/backlog/issue`,
        {
          method: 'POST',
          signal: writeSignal,
          body: JSON.stringify({ issues: [key] })
        }
      )
    }
    return { ok: true }
  } catch (error) {
    if (isAuthError(error)) {
      await clearToken(entry)
      throw error
    }
    if (isWriteDeadlineAbort(error, writeSignal)) {
      return { ok: false, error: JIRA_WRITE_TIMEOUT_MESSAGE, timedOut: true }
    }
    return describeUpdateFailure(error)
  } finally {
    release()
  }
}

export async function addIssueComment(
  key: string,
  body: string,
  siteId?: string | null,
  bodyFormat: JiraCommentBodyFormat = 'plain'
): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
  const entry = (await getClients(siteId))[0]
  if (!entry) {
    return taskProviderFailure('jira.notConnected', 'Not connected to Jira.')
  }
  await acquire()
  try {
    const comment = await jiraRequest<{ id: string }>(
      entry,
      `${apiBasePath(entry.site)}/issue/${encodeURIComponent(key)}/comment`,
      {
        method: 'POST',
        // Why the branch: only Orca's own composer writes Markdown, and only it
        // may be reinterpreted — a body from the CLI or an already-wiki body must
        // reach Jira exactly as it was typed.
        body: JSON.stringify({
          body:
            bodyFormat === 'markdown'
              ? markdownCommentBody(entry.site, body)
              : await toBodyText(entry.site, body)
        })
      }
    )
    return { ok: true, id: comment.id }
  } catch (error) {
    if (isAuthError(error)) {
      await clearToken(entry)
      throw error
    }
    if (error instanceof JiraRequestTimeoutError) {
      return { ok: false, error: JIRA_COMMENT_TIMEOUT_MESSAGE }
    }
    return error instanceof Error
      ? { ok: false, error: error.message }
      : taskProviderFailure('jira.commentFailed', 'Failed to add comment.')
  } finally {
    release()
  }
}

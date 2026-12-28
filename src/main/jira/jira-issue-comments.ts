import { setImmediate as yieldToEventLoop } from 'node:timers/promises'
import { requireStrictJiraSite } from './jira-read-failure'
import type { JiraComment, JiraSite } from '../../shared/jira/jira-types'
import {
  JIRA_IMAGE_MAX_BYTES,
  JIRA_IMAGE_MAX_REFERENCES,
  type JiraMediaFormat
} from '../../shared/jira/jira-attachment-image'
import { acquire, release } from './request-queue'
import { apiBasePath, jiraRequest, type JiraClientForSite } from './authenticated-request'
import { clearToken, getClients, isAuthError } from './client'
import {
  collectAdfMediaAttrs,
  type AdfToMarkdownOptions,
  type JiraAdfMediaAttrs
} from './adf-markdown'
import {
  extractAttachmentContentIdsFromHtml,
  selectPreferredAttachmentIds
} from './attachments/discovery'
import { collectRenderedImageAttachmentIds } from './jira-rendered-html'
import { mapJiraBody, mapUser } from './jira-issue-mapping'
import {
  flushMediaResolutionWarn,
  prepareMediaResolver,
  type MediaRequest
} from './jira-issue-media'
import { asRecord, asString, fetchPagedRecords, type JiraRecord } from './jira-record-pages'
import type { RenderedJiraHtmlOptions } from './jira-rendered-html'

async function mapComment(
  raw: JiraRecord,
  site: JiraSite,
  adfOptions?: AdfToMarkdownOptions,
  renderedOptions?: RenderedJiraHtmlOptions
): Promise<JiraComment> {
  return {
    id: asString(raw.id),
    body: await mapJiraBody(site, raw.body, raw.renderedBody, adfOptions, renderedOptions),
    createdAt: asString(raw.created, new Date().toISOString()),
    updatedAt: asString(raw.updated) || undefined,
    user: mapUser(raw.author)
  }
}

async function mapComments(
  comments: JiraRecord[],
  site: JiraSite,
  adfOptions?: AdfToMarkdownOptions,
  renderedOptions?: RenderedJiraHtmlOptions
): Promise<JiraComment[]> {
  const mapped: JiraComment[] = []
  for (const comment of comments) {
    // Keeps an issue with many comments from rendering them all in one turn.
    await yieldToEventLoop()
    mapped.push(await mapComment(comment, site, adfOptions, renderedOptions))
  }
  return mapped
}

/** Keep metadata JSON under the semaphore. */
async function collectCommentMediaRequest(
  client: JiraClientForSite,
  key: string,
  comments: JiraRecord[],
  mediaFormat?: JiraMediaFormat
): Promise<MediaRequest | undefined> {
  const htmlIds: string[] = []
  const seen = new Set<string>()
  const mediaAttrs: JiraAdfMediaAttrs[] = []
  const useRenderedHtmlIdsOnly = client.site.authType === 'server'
  for (const comment of comments) {
    const renderedBody = asString(comment.renderedBody)
    // Why image-only on a self-hosted site: those ids are the whole download list,
    // so a link to a non-image attachment must not take an image slot.
    const commentHtmlIds = useRenderedHtmlIdsOnly
      ? await collectRenderedImageAttachmentIds(renderedBody)
      : extractAttachmentContentIdsFromHtml(renderedBody)
    for (const id of commentHtmlIds) {
      if (!seen.has(id)) {
        seen.add(id)
        htmlIds.push(id)
      }
    }
    mediaAttrs.push(...collectAdfMediaAttrs(comment.body))
  }

  const needingCount = mediaAttrs.filter(
    (attrs) => !(attrs.url && /^https?:\/\//i.test(attrs.url))
  ).length
  // Why selectPreferredAttachmentIds yields nothing without attachment-needing media, so
  // HTML ids alone can never produce a download — skip the extra metadata request entirely.
  // For a self-hosted site the HTML ids *are* the work list, so they are the gate there.
  if (useRenderedHtmlIdsOnly ? htmlIds.length === 0 : needingCount === 0) {
    return undefined
  }

  // Comment media shares issue attachments; use the site's API version for Server/DC.
  let attachmentField: unknown
  try {
    const issue = await jiraRequest<JiraRecord>(
      client,
      `${apiBasePath(client.site)}/issue/${encodeURIComponent(key)}?fields=attachment`
    )
    attachmentField = asRecord(issue.fields).attachment
  } catch (error) {
    console.warn('[jira] comment attachment lookup failed:', error)
    return undefined
  }

  const selection = selectPreferredAttachmentIds({
    renderedHtmlIds: htmlIds,
    attachmentField,
    mediaAttrs,
    useRenderedHtmlIdsOnly,
    ...(mediaFormat ? { maxBytes: JIRA_IMAGE_MAX_BYTES, maxImages: JIRA_IMAGE_MAX_REFERENCES } : {})
  })
  if (selection.needCount === 0 && selection.preferredIds.length === 0) {
    return undefined
  }
  return {
    attachmentField,
    preferredIds: selection.preferredIds,
    needCount: selection.needCount,
    fallbackRan: selection.fallbackRan,
    issueKey: key
  }
}

export async function getIssueComments(
  key: string,
  siteId?: string | null,
  strict = false,
  mediaFormat?: JiraMediaFormat
): Promise<JiraComment[]> {
  const entries = await getClients(siteId)
  requireStrictJiraSite(entries, siteId, strict)
  const entry = entries[0]
  if (!entry) {
    return []
  }

  let comments: JiraRecord[] = []
  let mediaRequest: MediaRequest | undefined
  let held = false
  try {
    await acquire()
    held = true
    comments = await fetchPagedRecords(entry, 'comments', (startAt, maxResults) => {
      const params = new URLSearchParams({
        maxResults: String(maxResults),
        orderBy: 'created',
        startAt: String(startAt),
        expand: 'renderedBody'
      })
      return `${apiBasePath(entry.site)}/issue/${encodeURIComponent(key)}/comment?${params.toString()}`
    })
    mediaRequest = await collectCommentMediaRequest(entry, key, comments, mediaFormat)
  } catch (error) {
    if (isAuthError(error)) {
      await clearToken(entry)
      throw error
    }
    console.warn('[jira] getIssueComments failed:', error)
    if (strict) {
      throw error
    }
    return []
  } finally {
    if (held) {
      held = false
      release()
    }
  }

  try {
    const prepared = mediaRequest
      ? await prepareMediaResolver(entry, mediaRequest, mediaFormat)
      : undefined
    const mapped = await mapComments(comments, entry.site, prepared?.options, prepared?.htmlOptions)
    if (prepared) {
      flushMediaResolutionWarn(entry, prepared)
    }
    return mapped
  } catch (error) {
    console.warn('[jira] getIssueComments media load failed:', error)
    return mapComments(comments, entry.site)
  }
}

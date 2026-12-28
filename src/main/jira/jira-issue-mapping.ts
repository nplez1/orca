/* eslint-disable max-lines -- Why: upstream-owned file the 2026-12 sync pushed over the budget through merged lines; splitting costs a permanent sync hunk. */
import type {
  JiraCreateField,
  JiraCreateFieldAllowedValue,
  JiraIssue,
  JiraIssueType,
  JiraPriority,
  JiraProject,
  JiraSite,
  JiraStatus,
  JiraUser
} from '../../shared/jira/jira-types'
import { renderedJiraHtmlToBody, type RenderedJiraHtmlOptions } from './jira-rendered-html'
import { buildJiraCreateTextAdf } from '../../shared/jira/jira-create-adf'
import { adfDateText } from './adf-text-marks'
import { adfToMarkdownText, type AdfToMarkdownOptions } from './adf-markdown'
import { isAdfInlineNode } from './adf-nodes'
import {
  asRecord,
  asString,
  asStringArray,
  asFiniteNumber,
  type JiraPagedResponse,
  type JiraRecord
} from './jira-record-pages'

export const ISSUE_FIELDS = [
  'summary',
  'description',
  'project',
  'issuetype',
  'status',
  'resolution',
  'assignee',
  'reporter',
  'priority',
  'labels',
  'created',
  'updated',
  'parent',
  'timeoriginalestimate',
  'timeestimate'
]

// Lists need metadata without expensive description parsing.
export const ISSUE_LIST_FIELDS = ISSUE_FIELDS.filter((field) => field !== 'description')

// Only detail reads need attachment metadata for inline media.
export const ISSUE_DETAIL_FIELDS = [...ISSUE_FIELDS, 'attachment']
// Omitted timestamps would make mapJiraIssue report lookup time as creation/update time.
export const ISSUE_SUMMARY_FIELDS = [
  'summary',
  'project',
  'issuetype',
  'status',
  'resolution',
  'created',
  'updated'
]
export function avatarUrl(value: unknown): string | undefined {
  const avatars = asRecord(value)
  return (
    asString(avatars['48x48']) ||
    asString(avatars['32x32']) ||
    asString(avatars['24x24']) ||
    undefined
  )
}

export function mapUser(value: unknown): JiraUser | undefined {
  const user = asRecord(value)
  // Server/DC users have no accountId; name (login) and key are its stable ids.
  const accountId = asString(user.accountId) || asString(user.name) || asString(user.key)
  if (!accountId) {
    return undefined
  }
  return {
    accountId,
    displayName: asString(user.displayName, 'Unknown'),
    email: typeof user.emailAddress === 'string' ? user.emailAddress : undefined,
    avatarUrl: avatarUrl(user.avatarUrls)
  }
}

export function mapProject(value: unknown, site?: JiraSite): JiraProject {
  const project = asRecord(value)
  return {
    id: asString(project.id),
    key: asString(project.key),
    name: asString(project.name, asString(project.key)),
    siteId: site?.id,
    siteName: site?.displayName
  }
}

export function mapIssueType(value: unknown): JiraIssueType {
  const issueType = asRecord(value)
  return {
    id: asString(issueType.id),
    name: asString(issueType.name, 'Issue'),
    description: asString(issueType.description) || undefined,
    iconUrl: asString(issueType.iconUrl) || undefined,
    subtask: typeof issueType.subtask === 'boolean' ? issueType.subtask : undefined
  }
}

export function mapCreateFieldAllowedValue(value: unknown): JiraCreateFieldAllowedValue {
  const option = asRecord(value)
  return {
    id: asString(option.id) || undefined,
    value: asString(option.value) || undefined,
    name: asString(option.name) || undefined
  }
}

export function mapCreateField(value: unknown, fallbackKey = ''): JiraCreateField | null {
  const field = asRecord(value)
  const schema = asRecord(field.schema)
  const key =
    asString(field.key) ||
    asString(field.fieldId) ||
    asString(field.id) ||
    asString(field.fieldKey) ||
    fallbackKey
  if (!key) {
    return null
  }
  const allowedValues = Array.isArray(field.allowedValues)
    ? field.allowedValues.map(mapCreateFieldAllowedValue)
    : undefined
  return {
    key,
    name: asString(field.name, key),
    required: field.required === true,
    ...(field.hasDefaultValue === true ? { hasDefaultValue: true } : {}),
    schema: {
      type: asString(schema.type) || undefined,
      items: asString(schema.items) || undefined,
      system: asString(schema.system) || undefined,
      custom: asString(schema.custom) || undefined
    },
    allowedValues
  }
}

export function getCreateFieldRecords(response: JiraPagedResponse<JiraRecord>): JiraRecord[] {
  if (Array.isArray(response.values)) {
    return response.values
  }
  if (Array.isArray(response.fields)) {
    return response.fields
  }
  if (response.fields && typeof response.fields === 'object') {
    return Object.entries(response.fields).map(([key, value]) => ({
      key,
      ...asRecord(value)
    }))
  }
  return []
}

export function mapPriority(value: unknown): JiraPriority | undefined {
  const priority = asRecord(value)
  const id = asString(priority.id)
  if (!id) {
    return undefined
  }
  return {
    id,
    name: asString(priority.name, 'Priority'),
    iconUrl: asString(priority.iconUrl) || undefined
  }
}

export function mapStatus(value: unknown, resolved = false): JiraStatus {
  const status = asRecord(value)
  const category = asRecord(status.statusCategory)
  const categoryKey = asString(category.key)
  // Older Jira Server omits statusCategory; a non-empty resolution marks those issues done.
  const inferredDone = !categoryKey && resolved
  return {
    id: asString(status.id),
    name: asString(status.name, 'Unknown'),
    categoryKey: categoryKey || (inferredDone ? 'done' : 'undefined'),
    categoryName: asString(category.name, inferredDone ? 'Done' : 'No Category'),
    colorName: asString(category.colorName) || undefined
  }
}

export function issueUrl(site: JiraSite, key: string): string {
  return `${site.siteUrl}/browse/${encodeURIComponent(key)}`
}

// REST v2 (Server/DC) bodies are wiki markup; v3 (Cloud) requires ADF documents.
export async function toBodyText(site: JiraSite, text: string): Promise<unknown> {
  if (site.authType === 'server') {
    const { markdownToWikiMarkup } = await import('./adf-wiki-markup')
    return markdownToWikiMarkup(text)
  }
  const { markdownToAdf } = await import('./markdown-adf')
  return markdownToAdf(text)
}

/** The description or comment body as markdown.
 *
 *  Self-hosted Jira v2 hands back wiki markup, whose macros (`{code}`, `{panel}`,
 *  `{*}`) render literally as Markdown, and the server's own HTML for it in
 *  `renderedFields`/`renderedBody`. Prefer that HTML; Cloud has no equivalent and
 *  keeps the ADF conversion. `renderedHtml` is empty on the summary paths, which
 *  do not read a body at all. */
export async function mapJiraBody(
  site: JiraSite,
  rawBody: unknown,
  renderedHtml: unknown,
  adfOptions?: AdfToMarkdownOptions,
  renderedOptions?: RenderedJiraHtmlOptions
): Promise<string> {
  const html = asString(renderedHtml)
  if (site.authType === 'server' && html.trim()) {
    return await renderedJiraHtmlToBody(html, { siteUrl: site.siteUrl, ...renderedOptions })
  }
  return adfToMarkdownText(rawBody, adfOptions)
}

/** Callers do not know the site type, so paragraph fields get the format its REST version accepts here. */
export function toCustomFieldValue(site: JiraSite, fieldKey: string, value: unknown): unknown {
  if (fieldKey === 'environment' && typeof value === 'string') {
    // The dialog's Environment is plain text, so Markdown marks in it stay literal.
    return site.authType === 'server' ? value : buildJiraCreateTextAdf(value)
  }
  if (site.authType === 'server' && asRecord(value).type === 'doc') {
    return adfPlainText(value)
  }
  return value
}

function adfPlainText(node: unknown): string {
  const { type, text, content, attrs } = asRecord(node)
  if (type === 'hardBreak') {
    return '\n'
  }
  if (!Array.isArray(content)) {
    // Dates, mentions, emoji and inline cards keep their text in attrs, as adf-text-marks.ts reads them.
    const dateText = adfDateText(node)
    if (dateText !== null) {
      return dateText
    }
    const { text: label, shortName, url } = asRecord(attrs)
    return asString(text) || asString(label) || asString(shortName) || asString(url)
  }
  return content.map(adfPlainText).join(content.every(isAdfInlineNode) ? '' : '\n')
}

/** Site-specific custom field ids for agile data; discovered per site, see jira-agile-fields.ts. */
export type JiraAgileFieldIds = {
  sprint?: string
  storyPoints?: string[]
}

/** The site's custom field ids `mapJiraIssue` reads back: the agile planning fields,
 *  plus its user-picker fields, which name the roles an issue carries besides its
 *  assignee (Dev, QE, …). */
export type JiraIssueFieldIds = JiraAgileFieldIds & {
  roleFields?: readonly string[]
}

/** `undefined` = the site's role fields were never read, so no extra roles are known;
 *  `[]` = read, and nobody holds one. */
function mapRoleAssignees(
  fields: JiraRecord,
  roleFields: readonly string[] | undefined
): JiraUser[] | undefined {
  if (!roleFields || roleFields.length === 0) {
    return undefined
  }
  const users: JiraUser[] = []
  const seen = new Set<string>()
  for (const id of roleFields) {
    const raw = fields[id]
    for (const entry of Array.isArray(raw) ? raw : [raw]) {
      const user = mapUser(entry)
      // A person holding two roles is one role holder.
      if (user && !seen.has(user.accountId)) {
        seen.add(user.accountId)
        users.push(user)
      }
    }
  }
  return users
}

function mapParent(value: unknown): JiraIssue['parent'] {
  const parent = asRecord(value)
  const key = asString(parent.key)
  if (!key) {
    return undefined
  }
  const fields = asRecord(parent.fields)
  return {
    key,
    title: asString(fields.summary, key),
    issueTypeName: asString(asRecord(fields.issuetype).name) || undefined
  }
}

// Cloud returns sprint objects; Server/DC returns "…Sprint@…[id=1,…,name=Sprint 3,…]" strings.
function sprintName(value: unknown): string | undefined {
  if (typeof value === 'string') {
    return /name=(.*?)(?:,(?:startDate|endDate|completeDate|sequence|goal)=|\]$)/.exec(value)?.[1]
  }
  return asString(asRecord(value).name) || undefined
}

function sprintState(value: unknown): string | undefined {
  if (typeof value === 'string') {
    return /state=([^,\]]+)/.exec(value)?.[1]
  }
  return asString(asRecord(value).state) || undefined
}

// Sprints are ordered by ID; the last entry may be closed.
export function mapSprint(value: unknown): string | undefined {
  const sprints = Array.isArray(value) ? value : value ? [value] : []
  const active = sprints.find((sprint) => sprintState(sprint)?.toLowerCase() === 'active')
  return sprintName(active ?? sprints.at(-1))
}

/**
 * The issue's story points and the field they were read from. A site can expose
 * more than one points field, and a writer has to know which one produced the
 * value on screen or it would write where the view never reads.
 */
function mapStoryPoints(
  fields: JiraRecord,
  ids: readonly string[] | undefined
): Pick<JiraIssue, 'storyPoints' | 'storyPointsFieldId'> {
  for (const id of ids ?? []) {
    const value = asFiniteNumber(fields[id])
    if (value !== null) {
      return { storyPoints: value, storyPointsFieldId: id }
    }
  }
  // Why both keys even when unset: a refresh is spread onto the issue already on
  // screen, so an omitted key would leave points Jira no longer has.
  return { storyPoints: undefined, storyPointsFieldId: undefined }
}

export async function mapJiraIssue(
  site: JiraSite,
  raw: JiraRecord,
  adfOptions?: AdfToMarkdownOptions,
  fieldIds: JiraIssueFieldIds = {},
  renderedOptions?: RenderedJiraHtmlOptions
): Promise<JiraIssue> {
  const fields = asRecord(raw.fields)
  const key = asString(raw.key)
  const resolution = asRecord(fields.resolution)
  return {
    id: asString(raw.id, key),
    key,
    siteId: site.id,
    siteName: site.displayName,
    title: asString(fields.summary, key || 'Untitled issue'),
    description: await mapJiraBody(
      site,
      fields.description,
      asRecord(raw.renderedFields).description,
      adfOptions,
      renderedOptions
    ),
    url: issueUrl(site, key),
    project: mapProject(fields.project, site),
    issueType: mapIssueType(fields.issuetype),
    status: mapStatus(fields.status, Boolean(asString(resolution.id) || asString(resolution.name))),
    labels: asStringArray(fields.labels),
    assignee: mapUser(fields.assignee),
    reporter: mapUser(fields.reporter),
    roleAssignees: mapRoleAssignees(fields, fieldIds.roleFields),
    priority: mapPriority(fields.priority),
    parent: mapParent(fields.parent),
    sprint: fieldIds.sprint ? mapSprint(fields[fieldIds.sprint]) : undefined,
    ...mapStoryPoints(fields, fieldIds.storyPoints),
    originalEstimateSeconds: asFiniteNumber(fields.timeoriginalestimate) ?? undefined,
    remainingEstimateSeconds: asFiniteNumber(fields.timeestimate) ?? undefined,
    createdAt: asString(fields.created, new Date().toISOString()),
    updatedAt: asString(fields.updated, new Date().toISOString())
  }
}

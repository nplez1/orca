import { JiraIssueListFiltersParam } from './jira-quick-filter-params'
import { z } from 'zod'
import { lazyZodSchema } from '../../schema/lazy-zod-schema'
import {
  ClientWriteId,
  OptionalFiniteNumber,
  OptionalPlainString,
  OptionalString,
  TriStateSprintId,
  requiredString
} from '../rpc-param-primitives'

export const VALID_FILTERS = ['assigned', 'reported', 'all', 'done'] as const

export const SiteSelection = lazyZodSchema(() =>
  z
    .object({
      siteId: OptionalString,
      strict: z.boolean().optional()
    })
    .optional()
)

// Why: a site can expose thousands of boards, so the settings picker filters them
// by name server-side instead of paging the whole list. `name` is additive: older
// clients that send only siteId keep the unfiltered first page.
export const BoardListQuery = lazyZodSchema(() =>
  z
    .object({
      siteId: OptionalString,
      name: OptionalString
    })
    .optional()
)

export const Connect = lazyZodSchema(() =>
  z.object({
    siteUrl: requiredString('Site URL is required'),
    // Self-hosted PAT auth needs no email; connect() enforces it for Cloud.
    email: OptionalPlainString,
    apiToken: requiredString('API token is required'),
    authType: z.enum(['cloud', 'server']).optional()
  })
)

export const SelectSite = lazyZodSchema(() =>
  z.object({
    siteId: requiredString('Site ID is required')
  })
)

export const SearchIssues = lazyZodSchema(() =>
  z.object({
    jql: requiredString('Missing JQL'),
    limit: OptionalFiniteNumber,
    siteId: OptionalString,
    strict: z.boolean().optional()
  })
)

export const ListIssuesFields = lazyZodSchema(() =>
  z.object({
    filter: z.enum(VALID_FILTERS).optional(),
    limit: OptionalFiniteNumber,
    siteId: OptionalString,
    strict: z.boolean().optional(),
    filters: JiraIssueListFiltersParam.optional()
  })
)

export const ListIssues = lazyZodSchema(() => ListIssuesFields.optional())

// Why separate from SearchIssues: an older host strips the cursor fields it does
// not declare, so a "load more" sent through the array method would silently
// return page 1 again. The page methods are additive so both hosts keep working.
const IssuePageCursor = {
  pageToken: OptionalString,
  startAt: OptionalFiniteNumber
}

export const SearchIssuesPage = lazyZodSchema(() => SearchIssues.extend(IssuePageCursor))

export const ListIssuesPage = lazyZodSchema(() =>
  ListIssuesFields.extend(IssuePageCursor).optional()
)

export const IssueKey = lazyZodSchema(() =>
  z.object({
    key: requiredString('Issue key is required'),
    siteId: OptionalString,
    strict: z.boolean().optional(),
    mediaFormat: z.literal('reference').optional()
  })
)

export const AttachmentImage = lazyZodSchema(() =>
  z.object({
    reference: z.string().uuid(),
    transferId: z.string().uuid()
  })
)

export const CreateIssue = lazyZodSchema(() =>
  z.object({
    siteId: OptionalString,
    projectId: requiredString('Project is required'),
    issueTypeId: requiredString('Issue type is required'),
    title: requiredString('Title is required'),
    description: OptionalPlainString,
    customFields: z.record(z.string(), z.unknown()).optional(),
    userFieldKeys: z.array(z.string()).optional(),
    textFieldKeys: z.array(z.string()).optional(),
    clientWriteId: ClientWriteId.optional()
  })
)

// Why: the field-edit path targets custom fields; system fields have dedicated
// update fields, and the transition screen is the one place a workflow names
// them. Matches the local IPC narrowing so both hosts refuse the same payloads.
const CustomFieldUpdateMap = lazyZodSchema(() =>
  z
    .record(z.string(), z.unknown())
    .refine((value) => Object.keys(value).every((key) => key.startsWith('customfield_')), {
      message: 'Custom-field updates may only name custom fields'
    })
)

export const IssueUpdate = lazyZodSchema(() =>
  z.object({
    key: requiredString('Issue key is required'),
    siteId: OptionalString,
    updates: z
      .object({
        title: OptionalString,
        labels: z.array(z.string()).optional(),
        labelOperations: z
          .object({
            add: z.array(requiredString('Label cannot be empty')).optional(),
            remove: z.array(requiredString('Label cannot be empty')).optional()
          })
          .strict()
          .optional(),
        assigneeAccountId: z.union([z.string(), z.null()]).optional(),
        priorityId: z.union([z.string(), z.null()]).optional(),
        transitionId: OptionalString,
        transitionFields: z.record(z.string(), z.unknown()).optional(),
        transitionComment: z.string().optional(),
        // Why these stay declared: the zod object strips keys it does not name, and
        // the dispatcher hands the stripped object to the handler, so an undeclared
        // field would reach the host as a silent no-op on every remote runtime.
        transitionUserFieldKeys: z.array(z.string()).optional(),
        transitionTextFieldKeys: z.array(z.string()).optional(),
        customFields: CustomFieldUpdateMap.optional(),
        userFieldKeys: z.array(z.string()).optional(),
        textFieldKeys: z.array(z.string()).optional(),
        // Null moves the issue back to the board's backlog. A host that predates
        // sprint assignment strips it and reports success, so callers only send it
        // once the sprint read has answered (see `jira.getIssueSprintAssignment`).
        sprintId: TriStateSprintId
      })
      .refine((updates) => !(updates.labels && updates.labelOperations), {
        message: 'Pass labels or labelOperations, not both'
      })
  })
)

export const IssueComment = lazyZodSchema(() =>
  z.object({
    key: requiredString('Issue key is required'),
    body: requiredString('Comment body is required'),
    siteId: OptionalString,
    // Why optional: a client that omits it (an older one, or the CLI) sends text the
    // host stores verbatim, which is what every pre-composer caller already did.
    bodyFormat: z.enum(['plain', 'markdown']).optional(),
    clientWriteId: ClientWriteId.optional()
  })
)

export const ProjectIssueTypes = lazyZodSchema(() =>
  z.object({
    projectIdOrKey: requiredString('Project is required'),
    siteId: OptionalString,
    strict: z.boolean().optional()
  })
)

export const ProjectIssueTypeFields = lazyZodSchema(() =>
  z.object({
    projectIdOrKey: requiredString('Project is required'),
    issueTypeId: requiredString('Issue type is required'),
    siteId: OptionalString,
    strict: z.boolean().optional()
  })
)

export const AssignableUsers = lazyZodSchema(() =>
  z.object({
    key: requiredString('Issue key is required'),
    query: OptionalPlainString,
    siteId: OptionalString,
    strict: z.boolean().optional()
  })
)

export const UserSearch = lazyZodSchema(() =>
  z.object({
    query: OptionalPlainString,
    siteId: OptionalString
  })
)

export const ProjectStatusOrder = lazyZodSchema(() =>
  z.object({
    projectKey: requiredString('Project key is required'),
    siteId: OptionalString
  })
)

export const BoardIdentifier = lazyZodSchema(() =>
  z.object({
    boardId: requiredString('Board ID is required'),
    siteId: requiredString('Site ID is required')
  })
)

export const IssueSprintAssignment = lazyZodSchema(() =>
  z.object({
    key: requiredString('Issue key is required'),
    siteId: OptionalString,
    boardId: OptionalString
  })
)

const BoardIssuePageFields = {
  boardId: requiredString('Board ID is required'),
  siteId: requiredString('Site ID is required'),
  pageToken: OptionalString,
  startAt: OptionalFiniteNumber,
  maxResults: OptionalFiniteNumber
}

export const BoardIssuePage = lazyZodSchema(() =>
  z.discriminatedUnion('scope', [
    z.object({ ...BoardIssuePageFields, scope: z.literal('backlog') }),
    z.object({
      ...BoardIssuePageFields,
      scope: z.literal('sprint'),
      sprintId: requiredString('Sprint ID is required')
    })
  ])
)

export const CancelGenerateIssueSummary = lazyZodSchema(() =>
  z.object({
    siteId: requiredString('Site ID is required'),
    requestId: z.string().trim().min(1).max(128),
    draftId: z.string().trim().min(1).max(128)
  })
)

export const GenerateIssueSummary = lazyZodSchema(() =>
  CancelGenerateIssueSummary.extend({
    description: z.string().trim().min(1).max(32_000),
    projectName: z.string().max(255).optional(),
    issueTypeName: z.string().max(255).optional()
  })
)

import type { RuntimeClientTarget } from '../../../../shared/remote-runtime/host-catalog/runtime-client-target'
import type {
  JiraCreateIssueArgs,
  JiraCreateIssueResult,
  JiraUser
} from '../../../../shared/jira/jira-types'
import {
  JIRA_USER_FIELDS_RUNTIME_CAPABILITY,
  JIRA_USER_FIELDS_UPDATE_REQUIRED_MESSAGE
} from '../../../../shared/jira/jira-detail-capabilities'
import {
  assertRuntimeEnvironmentCapability,
  runtimeEnvironmentSupportsCapability
} from '../rpc/compatibility/runtime-capability-proof'
import { callRuntimeRpc } from '../rpc/calls/runtime-rpc-call'
import { callRememberedRuntimeWrite } from '../rpc/calls/remembered-runtime-write'
import { isRuntimeProviderSearchQueryWithinLimit } from '../issue-search/runtime-provider-search-bounds'
import { getJiraRuntimeTarget, type RuntimeJiraSettings } from './runtime-jira-target'
import { foldTextFieldsForTarget } from '../runtime-jira-text-fields'
import { JIRA_WRITE_RPC_TIMEOUT_MS } from '../../../../shared/jira/jira-write-deadline'

export async function jiraCreateIssue(
  settings: RuntimeJiraSettings,
  args: JiraCreateIssueArgs
): Promise<JiraCreateIssueResult> {
  const target = getJiraRuntimeTarget(settings)
  if (target.kind === 'environment' && (args.userFieldKeys?.length ?? 0) > 0) {
    await assertRuntimeEnvironmentCapability(
      target.environmentId,
      JIRA_USER_FIELDS_RUNTIME_CAPABILITY,
      JIRA_USER_FIELDS_UPDATE_REQUIRED_MESSAGE,
      30_000
    )
  }
  const folded = await foldTextFieldsForTarget(target, args.customFields, args.textFieldKeys)
  const adjustedArgs: JiraCreateIssueArgs = args.customFields
    ? { ...args, customFields: folded.values, textFieldKeys: folded.textFieldKeys }
    : args
  return target.kind === 'environment'
    ? callRememberedRuntimeWrite<JiraCreateIssueResult>(target, 'jira.createIssue', adjustedArgs, {
        // Why above the host's own deadline: the host's verdict on a create it aborted
        // says the issue may exist, and the client's generic timeout would hide it.
        timeoutMs: JIRA_WRITE_RPC_TIMEOUT_MS
      })
    : window.api.jira.createIssue(adjustedArgs)
}

export async function jiraListAssignableUsers(
  settings: RuntimeJiraSettings,
  key: string,
  query?: string,
  siteId?: string | null,
  strict = false
): Promise<JiraUser[]> {
  return jiraListAssignableUsersForTarget(
    getJiraRuntimeTarget(settings),
    key,
    query,
    siteId,
    strict
  )
}

export async function jiraListAssignableUsersForTarget(
  target: RuntimeClientTarget,
  key: string,
  query?: string,
  siteId?: string | null,
  strict = false
): Promise<JiraUser[]> {
  if (!isRuntimeProviderSearchQueryWithinLimit(query)) {
    return []
  }
  const args = { key, query, siteId: siteId ?? undefined, ...(strict ? { strict: true } : {}) }
  return target.kind === 'environment'
    ? callRuntimeRpc(target, 'jira.listAssignableUsers', args, { timeoutMs: 30_000 })
    : window.api.jira.listAssignableUsers(args)
}

// Remote hosts lack project search; use their capability-gated site search.
export async function jiraListAssignableUsersForProject(
  settings: RuntimeJiraSettings,
  projectIdOrKey: string,
  query?: string,
  siteId?: string | null
): Promise<JiraUser[]> {
  if (!isRuntimeProviderSearchQueryWithinLimit(query)) {
    return []
  }
  const target = getJiraRuntimeTarget(settings)
  if (target.kind === 'environment') {
    return jiraSearchUsers(settings, query, siteId)
  }
  return window.api.jira.listAssignableUsersForProject({
    projectIdOrKey,
    query,
    siteId: siteId ?? undefined
  })
}

export async function jiraSearchUsers(
  settings: RuntimeJiraSettings,
  query?: string,
  siteId?: string | null
): Promise<JiraUser[]> {
  if (!isRuntimeProviderSearchQueryWithinLimit(query)) {
    return []
  }
  const target = getJiraRuntimeTarget(settings)
  if (
    target.kind === 'environment' &&
    !(await runtimeEnvironmentSupportsCapability(
      target.environmentId,
      JIRA_USER_FIELDS_RUNTIME_CAPABILITY,
      30_000
    ))
  ) {
    return []
  }
  const args = { query, siteId: siteId ?? undefined }
  return target.kind === 'environment'
    ? callRuntimeRpc(target, 'jira.searchUsers', args, { timeoutMs: 30_000 })
    : window.api.jira.searchUsers(args)
}

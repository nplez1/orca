import type { RpcMethodName } from '../../../../shared/rpc-contract/rpc-params-catalog.generated'
import { JIRA_IMAGE_CAPABILITY } from '../../../../shared/jira/jira-attachment-image'
import { migrateLegacyJiraImages } from './runtime-jira-image-cache'
import type {
  JiraComment,
  JiraCommentBodyFormat,
  JiraEditableField,
  JiraIssue,
  JiraIssueUpdate,
  JiraMutationResult,
  JiraPriority,
  JiraTransition
} from '../../../../shared/jira/jira-types'
import type { JiraCommentResult } from '../../../../shared/rpc-contract/jira/jira-rpc-results'
import type { RuntimeClientTarget } from '../../../../shared/remote-runtime/host-catalog/runtime-client-target'
import { hasRuntimeRpcErrorCode } from '../../../../shared/remote-runtime/rpc/runtime-rpc-error-code'
import {
  assertJiraTransitionFieldsSupported,
  jiraCapabilityProbeForTarget
} from '../jira-capability-probe'
import { runtimeEnvironmentSupportsCapability } from '../rpc/compatibility/runtime-capability-proof'
import { callRuntimeRpc } from '../rpc/calls/runtime-rpc-call'
import { callRememberedRuntimeWrite } from '../rpc/calls/remembered-runtime-write'
import { JIRA_AGENT_ACCESS_RUNTIME_CAPABILITY } from '../../../../shared/jira/jira-agent-capability'
import { RuntimeRpcCallError } from '../rpc/calls/runtime-rpc-result'
import { readRuntimeJiraPayload } from './runtime-jira-payload-stream'
import { rethrowJiraWriteTimeout, withJiraWriteDeadline } from '../jira-write-deadline'
import { JIRA_WRITE_RPC_TIMEOUT_MS } from '../../../../shared/jira/jira-write-deadline'

export type { JiraCommentResult } from '../../../../shared/rpc-contract/jira/jira-rpc-results'

async function readRemoteJiraPayload<TResult>(
  target: { kind: 'environment'; environmentId: string },
  streamMethod: RpcMethodName,
  fallbackMethod: RpcMethodName,
  args: unknown
): Promise<TResult> {
  try {
    return await readRuntimeJiraPayload<TResult>(target, streamMethod, args)
  } catch (error) {
    if (!(error instanceof RuntimeRpcCallError) || error.code !== 'method_not_found') {
      throw error
    }
    // Older runtimes lack image streaming but still serve text through the original one-shot method.
    return callRuntimeRpc<TResult>(target, fallbackMethod, args, { timeoutMs: 30_000 })
  }
}

export async function jiraGetIssueForTarget(
  target: RuntimeClientTarget,
  key: string,
  siteId?: string | null
): Promise<JiraIssue | null> {
  const references =
    target.kind === 'local' ||
    (await runtimeEnvironmentSupportsCapability(target.environmentId, JIRA_IMAGE_CAPABILITY))
  const args = {
    key,
    siteId: siteId ?? undefined,
    ...(references ? { mediaFormat: 'reference' as const } : {})
  }
  const issue =
    target.kind === 'environment'
      ? references
        ? await callRuntimeRpc(target, 'jira.getIssue', args, {
            timeoutMs: 30_000
          })
        : await readRemoteJiraPayload<JiraIssue | null>(
            target,
            'jira.getIssueStream',
            'jira.getIssue',
            args
          )
      : await window.api.jira.getIssue(args)
  return issue
    ? { ...issue, description: migrateLegacyJiraImages(issue.description ?? '', target) }
    : null
}

export async function jiraUpdateIssueForTarget(
  target: RuntimeClientTarget,
  key: string,
  updates: JiraIssueUpdate,
  siteId?: string | null
): Promise<JiraMutationResult> {
  if (
    target.kind === 'environment' &&
    (updates.transitionFields || updates.transitionComment !== undefined)
  ) {
    await assertJiraTransitionFieldsSupported(jiraCapabilityProbeForTarget(target), updates)
  }
  if (updates.labels && updates.labelOperations) {
    const { labels, labelOperations, ...fields } = updates
    // An older host drops label operations without an error, so it gets the whole list.
    const atomic =
      target.kind === 'local' ||
      (await runtimeEnvironmentSupportsCapability(
        target.environmentId,
        JIRA_AGENT_ACCESS_RUNTIME_CAPABILITY
      ))
    updates = { ...fields, ...(atomic ? { labelOperations } : { labels }) }
  }
  const args = { key, updates, siteId: siteId ?? undefined }
  return withJiraWriteDeadline(
    (target.kind === 'environment'
      ? callRuntimeRpc<JiraMutationResult>(target, 'jira.updateIssue', args, {
          timeoutMs: JIRA_WRITE_RPC_TIMEOUT_MS
        })
      : window.api.jira.updateIssue(args)
    ).catch(rethrowJiraWriteTimeout)
  )
}

export async function jiraAddIssueCommentForTarget(
  target: RuntimeClientTarget,
  key: string,
  body: string,
  siteId?: string | null,
  /** Omitted by a caller that already sent plain text; the host stores it verbatim. */
  bodyFormat?: JiraCommentBodyFormat
): Promise<JiraCommentResult> {
  const args = { key, body, siteId: siteId ?? undefined, bodyFormat }
  return target.kind === 'environment'
    ? callRememberedRuntimeWrite<JiraCommentResult>(target, 'jira.addIssueComment', args, {
        // Why above the host's own deadline: the host's verdict on a comment it aborted
        // says the comment may exist, and the client's generic timeout would hide it.
        timeoutMs: JIRA_WRITE_RPC_TIMEOUT_MS
      })
    : window.api.jira.addIssueComment(args)
}

/**
 * Fields the user can edit on an existing issue, with the values it holds. A remote
 * runtime that predates the method cannot answer; editing is then simply unavailable,
 * so the miss degrades to an empty list instead of failing the detail view.
 */
export async function jiraListEditFieldsForTarget(
  target: RuntimeClientTarget,
  key: string,
  siteId?: string | null,
  /** Ask for the failure instead of an empty list, for a surface that would
   *  otherwise render an empty form as "nothing to edit". */
  strict = false
): Promise<JiraEditableField[]> {
  const args = { key, siteId: siteId ?? undefined, ...(strict ? { strict: true } : {}) }
  try {
    return target.kind === 'environment'
      ? await callRuntimeRpc<JiraEditableField[]>(target, 'jira.listEditFields', args, {
          timeoutMs: 30_000
        })
      : await window.api.jira.listEditFields(args)
  } catch (error) {
    // Why outside the branch: a host that predates the method cannot answer for editing,
    // which is "unavailable", not "this read failed" — the web client included, whose
    // call rejects with a plain Error carrying a code rather than a RuntimeRpcCallError.
    if (hasRuntimeRpcErrorCode(error, 'method_not_found')) {
      return []
    }
    throw error
  }
}

export async function jiraIssueCommentsForTarget(
  target: RuntimeClientTarget,
  key: string,
  siteId?: string | null
): Promise<JiraComment[]> {
  const references =
    target.kind === 'local' ||
    (await runtimeEnvironmentSupportsCapability(target.environmentId, JIRA_IMAGE_CAPABILITY))
  const args = {
    key,
    siteId: siteId ?? undefined,
    strict: true,
    ...(references ? { mediaFormat: 'reference' as const } : {})
  }
  const comments =
    target.kind === 'environment'
      ? references
        ? await callRuntimeRpc(target, 'jira.issueComments', args, {
            timeoutMs: 30_000
          })
        : await readRemoteJiraPayload<JiraComment[]>(
            target,
            'jira.issueCommentsStream',
            'jira.issueComments',
            args
          )
      : await window.api.jira.issueComments(args)
  return comments.map((comment) => ({
    ...comment,
    body: migrateLegacyJiraImages(comment.body, target)
  }))
}

export async function jiraListPrioritiesForTarget(
  target: RuntimeClientTarget,
  siteId?: string | null,
  strict = false
): Promise<JiraPriority[]> {
  const args = { ...(siteId ? { siteId } : {}), ...(strict ? { strict: true } : {}) }
  return target.kind === 'environment'
    ? callRuntimeRpc<JiraPriority[]>(target, 'jira.listPriorities', args, { timeoutMs: 30_000 })
    : window.api.jira.listPriorities(args)
}

export async function jiraListTransitionsForTarget(
  target: RuntimeClientTarget,
  key: string,
  siteId?: string | null
): Promise<JiraTransition[]> {
  const args = { key, siteId: siteId ?? undefined, strict: true }
  return target.kind === 'environment'
    ? callRuntimeRpc(target, 'jira.listTransitions', args, { timeoutMs: 30_000 })
    : window.api.jira.listTransitions(args)
}

/* eslint-disable max-lines -- Why: upstream's listener plus the fork's pre-admit and post-gate
   guards. Moving them out is not possible without copying upstream's compact steps (plan §5.6). */
import { readHookAgentProcess } from '../../agent-status/process/agent-process-presence'
import { readHostVisibleProcess } from '../../agent-status/process/linux-pid-namespace'
import { isInheritedHookStatus } from '../presence/agent-hook-presence-transition'
import { readHookProcessAdmission } from '../presence/agent-hook-owner-presence'
import type { AgentMainAgentStatus } from '../../agent-status/lifecycle/main-agent-status'
import type { AgentHookSource } from '../transport/agent-hook-relay'
import {
  admitLocalClaudeCompactCompletion,
  readClaudeCompactTrigger
} from '../providers/claude/lifecycle/claude-compact-completion'
import {
  buildProcessExitSessionEndEvent,
  isProcessExitSessionEnd,
  parseHookEnvelope
} from '../hook-envelope'
import { readFirstString } from '../interactive-tool'
import type { AgentHookEventPayload } from '../listener-event'
import { normalizeClaudePromptId, normalizeGrokPromptId } from '../listener-limits'
import type { HookListenerState } from '../listener-state'
import { extractPromptText } from '../prompt-fields'
import { gatePaneStateOnDescendants } from '../descendant-pane-state'
import { admitNestedAgentPost } from '../pi-claude-child-events'
import { normalizeProviderEvent } from '../provider-dispatch'
import { hasExplicitUserPrompt, isNewTurnEvent } from '../provider-event-routing'
import { hasExplicitAmpPrompt } from '../providers/amp/amp-events'
import {
  isOpenCodeSharedServerPost,
  resolveOpenCodeSharedServerEnvelope,
  suppressOpenCodeSharedServerPost,
  trackOpenCodePaneLaunchToken
} from '../opencode-session-registry'
import {
  applyPiScheduledWorkHold,
  forgetPiHoldOpenedOnPlaceholder,
  hookPayloadArmsScheduledWork,
  recordPiScheduledWork,
  rememberPiHoldOpenedOnPlaceholder
} from '../providers/pi-pane-hold-evidence'
import { PI_RESTATEMENT_EVENTS } from '../providers/pi-family/pi-family-events'
import { claudeRowHasUnlistedLiveWork } from '../providers/claude/lifecycle/claude-pane-hold-evidence'
import { readString } from '../tool-input-preview'
import { readClaudeBatchSettledRequests } from '../claude-settled-permission-requests'
import { hasSeparateHookSessionAdmission, readPaneSessionContext } from '../pane-provider-session'
import { withMuseLiveEffort } from '../providers/muse/muse-live-effort'
import { routeJcodeHelperHook } from '../providers/jcode/jcode-helper-permission-wait'
import { readTurnlessPost } from './turnless-post-placeholder'
import { orderClaudeHook } from '../providers/claude/lifecycle/claude-prompt-turn-order'
import { createClaudeClearSessionContext } from '../providers/claude/lifecycle/claude-clear-session'

/** A sandboxed agent's hook that arrives after its end; with no process recorded, only its session tells. */
function isLateSandboxedHook(
  hook: { source: AgentHookSource; eventName: unknown; session: string | undefined },
  row: AgentHookEventPayload | undefined
): boolean {
  const recorded = row?.agentPresence
  return (
    recorded?.ended === true &&
    !recorded.process &&
    hook.session !== undefined &&
    recorded.session === hook.session &&
    !isNewTurnEvent(hook.source, hook.eventName)
  )
}

/** Canonical transport-agnostic normalization entry shared by main and relay listeners. */

export function normalizeHookPayload(
  state: HookListenerState,
  source: AgentHookSource,
  body: unknown,
  expectedEnv: string,
  options: {
    deferCompactOwnershipToClient?: boolean
    /** A restarted relay has no row to restate, but its client may. */
    deferRowRestatementToClient?: boolean
    previousOpenCodeMainAgent?: AgentMainAgentStatus
    bindingStatusByPaneKey?: ReadonlyMap<string, AgentHookEventPayload>
    ownsHoldRetraction?: boolean
    /** Spool replay restates recorded evidence; it never advances turn identity. */
    isReplay?: boolean
    admitOpenCodeTui?: (
      identity: Pick<
        AgentHookEventPayload,
        'paneKey' | 'launchToken' | 'hookEventName' | 'hasExplicitPrompt'
      >
    ) => boolean | 'preserve-poster'
  } = {}
): AgentHookEventPayload | null {
  state.pendingHoldRetraction = undefined
  const envelope = parseHookEnvelope(state, source, body, expectedEnv, options.isReplay)
  if (!envelope) {
    return null
  }
  const {
    record,
    eventName,
    paneKey: stampedPaneKey,
    hookPayloadRecord,
    tabId: stampedTabId,
    worktreeId: stampedWorktreeId,
    launchToken: stampedLaunchToken
  } = envelope
  if (source === 'claude') {
    state.claudeUnconfirmedRestoredStatusPaneKeys.delete(stampedPaneKey)
  }
  const sessions = readPaneSessionContext(state, source, envelope, eventName)
  const { providerSession, statusAdmissionSession, antigravityTranscriptOrigin } = sessions
  // Before prompt and tool caches: a helper's turn must not reset the root turn's caches either.
  const helper = routeJcodeHelperHook(state, source, envelope, options.bindingStatusByPaneKey)
  if (helper !== undefined) {
    return helper
  }
  if (source === 'opencode' && record.opencodeTui === 1 && !providerSession) {
    return null
  }
  if (suppressOpenCodeSharedServerPost(state, source, record, providerSession?.id)) {
    return null
  }
  const extractedPrompt = extractPromptText(hookPayloadRecord)
  // A TUI's physical launch must pass the host fence before borrowing its creator's identity.
  const tuiAdmission =
    source === 'opencode' && record.opencodeTui === 1 && isOpenCodeSharedServerPost(source, record)
      ? options.admitOpenCodeTui?.({
          paneKey: stampedPaneKey,
          launchToken: stampedLaunchToken,
          hookEventName: typeof eventName === 'string' ? eventName : undefined,
          hasExplicitPrompt: hasExplicitUserPrompt(
            source,
            eventName,
            extractedPrompt,
            extractedPrompt.text
          )
        })
      : undefined
  if (tuiAdmission === false) {
    return null
  }
  // Rewrite frozen OpenCode1 server stamps before status/routing/fences use the wrong pane (#21359).
  const stamped = {
    paneKey: stampedPaneKey,
    tabId: stampedTabId,
    worktreeId: stampedWorktreeId,
    launchToken: stampedLaunchToken
  }
  const { paneKey, tabId, worktreeId, launchToken } =
    tuiAdmission === 'preserve-poster'
      ? stamped
      : resolveOpenCodeSharedServerEnvelope({
          state,
          source,
          stamped,
          sessionId: providerSession?.id,
          body: record
        })
  // Track only resolved tokens or stale shared-server stamps can poison the live pane cache.
  if (tuiAdmission !== 'preserve-poster') {
    trackOpenCodePaneLaunchToken(state, paneKey, launchToken)
  }
  const providerPromptId =
    source === 'claude'
      ? normalizeClaudePromptId(hookPayloadRecord.prompt_id)
      : source === 'grok'
        ? normalizeGrokPromptId(hookPayloadRecord.promptId ?? hookPayloadRecord.prompt_id)
        : undefined
  const compactTrigger = readClaudeCompactTrigger(source, eventName, hookPayloadRecord)
  if (compactTrigger === null) {
    return null
  }
  const previousStatus = state.lastStatusByPaneKey.get(paneKey)
  // Why first: a pane can host two nested agents — a pi session nested inside its own, and the
  // claude CLI child that run started — and neither may reach a provider fold as the pane's agent.
  const nested = admitNestedAgentPost({
    state,
    source,
    paneKey,
    eventName,
    hookPayload: hookPayloadRecord,
    providerSession,
    previousStatus,
    paneSource: previousStatus?.source ?? source,
    coords: { tabId, worktreeId, launchToken }
  })
  // Why a refusal is safe here: it is gated on a live child run of THIS pane, so it can only last
  // as long as that run — a lost `session_start` costs the new session its posts until the child it
  // is unrelated to finishes, not forever.
  if (nested.kind !== 'pass') {
    return nested.kind === 'refuse' ? null : nested.event
  }
  const reportedProcess = readHookAgentProcess(source, record.agentProcess)
  const agentProcess = readHostVisibleProcess(reportedProcess)
  const admissionStatus =
    hasSeparateHookSessionAdmission(source) && options.bindingStatusByPaneKey
      ? options.bindingStatusByPaneKey.get(paneKey)
      : previousStatus
  // A relay's provider view lags its committed rows; process evidence reads the committed one.
  const committedRows = options.bindingStatusByPaneKey ?? state.lastStatusByPaneKey
  const processAdmission = readHookProcessAdmission(state, committedRows, {
    paneKey,
    worktreeId,
    process: agentProcess
  })
  const isSandboxed = reportedProcess !== undefined && agentProcess === undefined
  const claudeClear = createClaudeClearSessionContext({
    state,
    source,
    paneKey,
    eventName,
    hookPayload: hookPayloadRecord,
    continuesOwnerSession: sessions.continuesOwnerSession === true,
    previousStatus,
    sessionId: providerSession?.id,
    isReplay: options.isReplay === true
  })
  if (
    processAdmission.refused ||
    (isSandboxed &&
      isLateSandboxedHook(
        { source, eventName, session: providerSession?.id },
        committedRows.get(paneKey)
      )) ||
    isInheritedHookStatus(
      {
        paneKey,
        worktreeId,
        connectionId: null,
        providerSession: providerSession ?? undefined,
        statusAdmissionSession,
        ...claudeClear.markers,
        agentPresence: reportedProcess ? { agent: source, process: reportedProcess } : undefined,
        payload: { agentType: source, state: 'working', prompt: '' }
      },
      admissionStatus,
      processAdmission.verdict
    )
  ) {
    return null
  }
  claudeClear.observeEnd()
  // Only manual PostCompact clears a turn; auto compaction must not consume its ownership slot.
  if (
    !admitLocalClaudeCompactCompletion(
      state,
      source,
      eventName,
      compactTrigger,
      paneKey,
      previousStatus,
      providerPromptId,
      providerSession ?? undefined,
      options.deferCompactOwnershipToClient === true
    )
  ) {
    return null
  }

  const agentPresence = agentProcess
    ? { agent: source, process: agentProcess, sessionOwner: true as const }
    : undefined
  if (reportedProcess && isProcessExitSessionEnd(eventName, hookPayloadRecord)) {
    return buildProcessExitSessionEndEvent({
      eventName,
      hookPayload: hookPayloadRecord,
      paneKey,
      source,
      launchToken,
      tabId,
      worktreeId,
      providerSession: providerSession ?? undefined,
      agentPresence: agentPresence ?? { agent: source },
      previousPayload: previousStatus?.payload
    })
  }

  // Only admitted events may advance turn identity.
  const turnOrder = orderClaudeHook(state, source, paneKey, eventName, hookPayloadRecord, options)
  if (!turnOrder) {
    return null
  }
  const promptText = extractedPrompt.text
  const heldDescendantRow =
    (state.lastStatusByPaneKey.get(paneKey)?.payload.subagents?.length ?? 0) > 0
  // Why: upstream names a Claude PermissionRequest's request inside orderClaudeHook now, so the
  // fork's own rename pass here is gone; heldDescendantRow still feeds the pi claimed-row guard.
  const dispatched = normalizeProviderEvent({
    state,
    source,
    eventName: turnOrder.eventName,
    opensTurn: turnOrder.opensTurn,
    promptText: extractedPrompt.text,
    paneKey,
    hookPayload: turnOrder.hookPayload,
    envelope: record,
    extractedPrompt,
    previousOpenCodeMainAgent: options.previousOpenCodeMainAgent,
    ownsHoldRetraction: options.ownsHoldRetraction === true,
    claimedBeyondDescendants:
      source === 'pi' && heldDescendantRow && hookPayloadArmsScheduledWork(hookPayloadRecord),
    antigravityTranscriptOrigin,
    bindingStatusByPaneKey: options.bindingStatusByPaneKey,
    incomingProcess: agentProcess
  })
  // Why the extra pi case: `pi --no-session` still owns the pane, and a pane with no row at all has
  // nothing for a title wait to repaint, so an idle dialog it opens never reaches Needs You (#231).
  const turnlessPost = readTurnlessPost(source, eventName, hookPayloadRecord, {
    hasProviderSession:
      providerSession !== null || (source === 'pi' && eventName === 'session_start'),
    clientMayHoldRow: options.deferRowRestatementToClient === true && !previousStatus
  })
  // Why: a session_start is this lane's descendant-scope reset, so it is also the one place the
  // pane's own verdict can be re-established — otherwise the next child event reads the absence of
  // a verdict as `working`. Gating the placeholder does that, and recomputes the hold from the live
  // child set this same post carried, which is what a resume republishes for a session still held.
  const heldPlaceholder =
    turnlessPost.placeholder !== null
      ? gatePaneStateOnDescendants(state, paneKey, turnlessPost.placeholder)
      : null
  const transportPayload = dispatched.payload ?? heldPlaceholder
  if (source === 'pi') {
    recordPiScheduledWork(state, paneKey, hookPayloadRecord)
  }
  const heldTransport =
    source === 'pi' ? applyPiScheduledWorkHold(state, paneKey, transportPayload) : transportPayload
  if (source === 'pi') {
    if (heldPlaceholder !== null) {
      if (heldPlaceholder.state === 'done' && heldTransport?.workingMode === 'monitoring') {
        rememberPiHoldOpenedOnPlaceholder(state, paneKey)
      } else {
        forgetPiHoldOpenedOnPlaceholder(state, paneKey)
      }
    } else if (!PI_RESTATEMENT_EVENTS.has(eventName)) {
      forgetPiHoldOpenedOnPlaceholder(state, paneKey)
    }
  }
  // Why a session boundary, and only on a still-idle row: this reports a session start, not a turn that
  // ended — without the flag a relaunch over a crashed `working` row reads as a finished turn, and an
  // automation's "turn done since dispatchedAt" check can pass before the turn started.
  const piHeldPayload =
    heldPlaceholder !== null && heldTransport?.state === 'done'
      ? { ...heldTransport, sessionBoundary: true }
      : heldTransport
  // Why: an identity-only record is what discards a status row, so it is only right while there is
  // no state to publish. A resume whose children are still live — or whose loops are still armed —
  // does have one, and publishing it is how the pane gets its hold back instead of waiting.
  const piResumePublishesState =
    piHeldPayload?.workingMode === 'monitoring' || (piHeldPayload?.subagents?.length ?? 0) > 0
  const turnlessMarkers =
    turnlessPost.markers.providerSessionOnly === true && piResumePublishesState
      ? {}
      : turnlessPost.markers
  const restoredUnconfirmed =
    source === 'claude' && state.claudeUnconfirmedRestoredStatusPaneKeys.delete(paneKey)
  if (!piHeldPayload) {
    return null
  }
  claudeClear.recordEmission()
  state.pendingHoldRetraction = undefined
  const grokActiveTurn = source === 'grok' ? state.grokActiveTurnByPaneKey.get(paneKey) : undefined
  const claudeBatchSettledRequests =
    source === 'claude' && eventName === 'PostToolBatch'
      ? readClaudeBatchSettledRequests(hookPayloadRecord)
      : undefined

  return {
    paneKey,
    source,
    agentPresence,
    launchToken,
    tabId,
    worktreeId,
    // Normalization is transport-agnostic; only ingestRemote knows the mux identity to stamp.
    connectionId: null,
    ...(restoredUnconfirmed ? { restoredUnconfirmed: true } : {}),
    // Why: nothing on a descendant's event describes the pane's own turn — counting a child's
    // prompt as a user submit would move turn-scoped state (telemetry, permission stickiness)
    // on the parent.
    hasExplicitPrompt: dispatched.descendantScoped
      ? undefined
      : source === 'amp'
        ? hasExplicitAmpPrompt(eventName, promptText, hookPayloadRecord)
          ? true
          : undefined
        : hasExplicitUserPrompt(
            source,
            dispatched.eventName,
            extractedPrompt,
            dispatched.resolvedPromptText,
            dispatched.hasTranscriptPromptEvidence
          ),
    promptInteractionKey: dispatched.promptInteractionKey,
    hookEventName: typeof dispatched.eventName === 'string' ? dispatched.eventName : undefined,
    providerPromptId:
      source === 'grok' ? (grokActiveTurn?.promptId ?? providerPromptId) : providerPromptId,
    grokPromptBoundary: grokActiveTurn ? true : undefined,
    compactTrigger,
    toolUseId: readFirstString(turnOrder.hookPayload, ['tool_use_id', 'toolUseId']),
    toolAgentId: readFirstString(hookPayloadRecord, ['agent_id', 'agentId']),
    teammateName:
      source === 'claude' && eventName === 'TeammateIdle'
        ? readString(hookPayloadRecord, 'teammate_name')
        : undefined,
    toolAgentType: readString(hookPayloadRecord, 'agent_type'),
    ...(source === 'claude'
      ? {
          claudeRunningNonAgentTask: claudeRowHasUnlistedLiveWork(state, paneKey)
        }
      : {}),
    ...(claudeBatchSettledRequests ? { claudeSettledRequests: claudeBatchSettledRequests } : {}),
    ...(providerSession
      ? {
          providerSession:
            source === 'muse'
              ? withMuseLiveEffort(state, paneKey, providerSession)
              : providerSession
        }
      : {}),
    ...(statusAdmissionSession ? { statusAdmissionSession } : {}),
    ...claudeClear.markers,
    ...turnlessMarkers,
    ...dispatched.hostTurnSignals,
    ...turnOrder.hostTurnSignals,
    ...(dispatched.replyCandidate ? { replyCandidate: dispatched.replyCandidate } : {}),
    payload: piHeldPayload
  }
}

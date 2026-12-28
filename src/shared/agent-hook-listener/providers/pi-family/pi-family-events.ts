import {
  normalizeAgentStatusPayload,
  type ParsedAgentStatusPayload
} from '../../../agent-status/contracts/agent-status-types'
import {
  failedMainAgentStatus,
  mainAgentState
} from '../../../agent-status/lifecycle/main-agent-status'
import { isAskUserQuestionTool } from '../../../agent-status/lifecycle/agent-question-answered-intent'
import { clearPaneTurnCacheState, type HookListenerState } from '../../listener-state'
import { resolvePrompt, resolveToolState } from '../../prompt-fields'
import { extractToolFields, isNewTurnEvent } from '../../provider-event-routing'
import { readString } from '../../tool-input-preview'
import { isPiRowRestatement, readPiComposerDraftReport, restatePiRow } from './pi-row-restatement'
import { parseOmpPlanReviewPrompt } from '../../../native-chat/input/questions/omp-plan-review-prompt'
import {
  hookPayloadArmsScheduledWork,
  forgetPiHoldOpenedOnPlaceholder,
  piHoldOpenedOnPlaceholder,
  rememberPiHoldOpenedOnPlaceholder
} from '../pi-pane-hold-evidence'

/** Events that restate an existing row between turns instead of opening one of their own. */
export const PI_RESTATEMENT_EVENTS: ReadonlySet<unknown> = new Set([
  'model_select',
  'subagents_update',
  'scheduled_work_update'
])

/** Normalize Pi/OMP/Prime lifecycle, question waits and live roster/model evidence; ignore events with no status. */
export function normalizePiCompatibleEvent(
  state: HookListenerState,
  agentType: 'pi' | 'omp' | 'prime-agent',
  eventName: unknown,
  promptText: string,
  paneKey: string,
  hookPayload: Record<string, unknown>
): ParsedAgentStatusPayload | null {
  // Only OMP stamps provider/id on every post.
  const model = readString(hookPayload, 'model')
  const modelSwitchCommand =
    hookPayload.model_switch_command === 'orca-model' ? 'orca-model' : undefined
  if (agentType === 'omp' && eventName === 'session_start') {
    return normalizeOmpSessionStart(state, paneKey, model, modelSwitchCommand)
  }
  if (eventName === 'session_start') {
    // Open/resume is idle; discard stale turn details without starting work.
    clearPaneTurnCacheState(state, paneKey)
    // Why: a custom modal can switch sessions before its promise resolves.
    if (agentType !== 'pi' || hookPayload.ui_prompt_active !== true) {
      return null
    }
  }
  // Each post carries the whole live roster; absence means none.
  const subagents = hookPayload.subagents
  const composerDraft = agentType === 'pi' ? readPiComposerDraftReport(hookPayload) : undefined
  if (isPiRowRestatement(agentType, eventName) && !PI_RESTATEMENT_EVENTS.has(eventName)) {
    return restatePiRow(state.lastStatusByPaneKey.get(paneKey), eventName, {
      agentType,
      model,
      modelSwitchCommand,
      subagents,
      composerDraft
    })
  }
  if (PI_RESTATEMENT_EVENTS.has(eventName) || isPiRowRestatement(agentType, eventName)) {
    // Restate inter-turn model/child/scheduled changes on an existing visible row; hidden resume placeholders carry no state.
    const previous = state.lastStatusByPaneKey.get(paneKey)
    const armsScheduledWork = hookPayloadArmsScheduledWork(hookPayload)
    if (
      !previous ||
      (previous.providerSessionOnly === true && !armsScheduledWork) ||
      previous.payload.agentType !== agentType ||
      (eventName === 'model_select' && !model)
    ) {
      return null
    }
    const restated = restatedLeadFields(state, paneKey, previous.payload)
    const placeholderOpened = piHoldOpenedOnPlaceholder(state, paneKey)
    if (armsScheduledWork) {
      if (previous.payload.sessionBoundary === true) {
        rememberPiHoldOpenedOnPlaceholder(state, paneKey)
      }
    } else if (placeholderOpened && restated.state === 'done') {
      forgetPiHoldOpenedOnPlaceholder(state, paneKey)
    }
    return normalizeAgentStatusPayload({
      ...previous.payload,
      // Why for every restatement: the row it restates may be held `working` by a finished turn, and a
      // restatement that republishes that `working` as the lead's verdict pins the badge for good.
      ...restated,
      ...(armsScheduledWork
        ? { sessionBoundary: undefined }
        : placeholderOpened && restated.state === 'done'
          ? { sessionBoundary: true }
          : {}),
      // OMP stamps its model on every post, so a roster post can outlive the model_select it replaced.
      ...(model ? { model, modelSwitchCommand } : {}),
      subagents,
      composerDraft
    })
  }

  // Use this event's tool_name so a cached question cannot reopen its wait.
  const toolName = readString(hookPayload, 'tool_name')
  const isPiCompatibleAsk =
    ((agentType === 'pi' && isAskUserQuestionTool(toolName)) ||
      (agentType === 'omp' && toolName === 'ask')) &&
    (eventName === 'tool_call' || eventName === 'tool_execution_start')
  // OMP emits approvals only after policy chooses a human prompt; ambient approval_mode (even yolo) cannot override that verdict.
  const isOmpApprovalRequest = agentType === 'omp' && eventName === 'tool_approval_requested'
  const isOmpApprovalResolution = agentType === 'omp' && eventName === 'tool_approval_resolved'
  const isOmpPlanReview = agentType === 'omp' && eventName === 'plan_review_requested'
  const isOmpPlanReviewEnd = agentType === 'omp' && eventName === 'plan_review_resolved'
  const isPiUiPrompt =
    agentType === 'pi' && (eventName === 'ui_prompt_start' || hookPayload.ui_prompt_active === true)
  const isPiUiPromptEnd = agentType === 'pi' && eventName === 'ui_prompt_end'
  // Why: Pi posts these only between a finished reply and its settle (compaction, or earlier subagents still running).
  const isPiFinishedReplyUnsettled =
    agentType === 'pi' && (eventName === 'compaction_start' || eventName === 'held_turn_end')

  let stateName =
    isPiCompatibleAsk || isOmpApprovalRequest || isOmpPlanReview
      ? 'blocked'
      : isPiFinishedReplyUnsettled ||
          eventName === 'before_agent_start' ||
          eventName === 'agent_start' ||
          eventName === 'tool_call' ||
          eventName === 'tool_execution_start' ||
          eventName === 'tool_execution_end' ||
          eventName === 'message_end'
        ? 'working'
        : eventName === 'agent_end'
          ? 'done'
          : null

  if (isPiUiPrompt) {
    stateName = 'waiting'
  } else if (isPiUiPromptEnd || isOmpPlanReviewEnd || isOmpApprovalResolution) {
    stateName = hookPayload.is_idle === true ? 'done' : 'working'
  }

  if (
    !stateName ||
    (stateName === 'working' && holdsOmpApproval(state, agentType, eventName, paneKey)) ||
    (eventName === 'agent_end' && holdsOmpPlanReview(state, agentType, hookPayload, paneKey))
  ) {
    return null
  }

  const snapshot = resolveToolState(
    state,
    paneKey,
    extractToolFields(agentType, eventName, hookPayload),
    { resetOnNewTurn: isNewTurnEvent(agentType, eventName) }
  )

  return normalizeAgentStatusPayload({
    state: stateName,
    prompt: resolvePrompt(state, paneKey, promptText, {
      resetOnNewTurn: isNewTurnEvent(agentType, eventName)
    }),
    agentType,
    model,
    modelSwitchCommand,
    toolName: snapshot.toolName,
    toolInput: snapshot.toolInput,
    interactivePrompt: snapshot.interactivePrompt,
    lastAssistantMessage: snapshot.lastAssistantMessage,
    lastAssistantMessageIsToolOutput: snapshot.lastAssistantMessageIsToolOutput,
    subagents,
    composerDraft,
    // Why: an unsettled reply row and its settle carry one finish time, so the reply is announced once.
    turnCompletedAt: hookPayload.turn_completed_at,
    // Why: Pi reports a user-cancelled run as an ordinary end; the extension marks it.
    interrupted: eventName === 'agent_end' && hookPayload.interrupted === true ? true : undefined,
    mainAgent:
      eventName === 'agent_end' && hookPayload.turn_failed === true
        ? failedMainAgentStatus()
        : undefined,
    // Why: the extension ends a run whose session was replaced; that is not a completed turn.
    ...(eventName === 'agent_end' && hookPayload.session_boundary === true
      ? { sessionBoundary: true }
      : {})
  })
}

/** A restatement re-derives the fold from the lead's OWN verdict, never from the row it is restating.
 *
 *  Three ways the published state stops being the lead's verdict, and all three must be undone here: the
 *  scheduled-work hold (recoverable from `mainAgent`), the descendant gate (recoverable from what the gate
 *  recorded), and both at once. Re-reading either as the verdict pins the row: the gate would store
 *  `working` for a finished turn, and the drain that follows would never settle it. */
function restatedLeadFields(
  state: HookListenerState,
  paneKey: string,
  previous: ParsedAgentStatusPayload
): Pick<ParsedAgentStatusPayload, 'state'> & { workingMode: undefined; mainAgent: undefined } {
  return {
    // fork-comment-ok: the ordering is the whole point and is not derivable from the expression
    // A host-side settle (Ctrl-C) writes `done` into the cached row without touching the record, so
    // the record must not outrank it. A hold only publishes `mainAgent` from a lead verdict.
    state:
      mainAgentState(previous) === 'done'
        ? 'done'
        : (state.descendantLeadStateByPaneKey.get(paneKey) ?? mainAgentState(previous)),
    workingMode: undefined,
    mainAgent: undefined
  }
}

/** OMP posts session_start only before its first run: an idle row whose model picker can already switch (#26191). */
function normalizeOmpSessionStart(
  state: HookListenerState,
  paneKey: string,
  model: string | undefined,
  modelSwitchCommand: 'orca-model' | undefined
): ParsedAgentStatusPayload | null {
  // An ended process leaves only a hidden resume row; its turn is not this session's.
  const entry = state.lastStatusByPaneKey.get(paneKey)
  const previous = entry?.providerSessionOnly ? undefined : entry?.payload
  if (previous?.agentType === 'omp') {
    // Older extensions replay it mid-turn, and a resumed pane keeps its last turn; only the model is new.
    return previous.state === 'done' && model
      ? normalizeAgentStatusPayload({ ...previous, model, modelSwitchCommand })
      : null
  }
  clearPaneTurnCacheState(state, paneKey)
  return normalizeAgentStatusPayload({
    state: 'done',
    prompt: '',
    agentType: 'omp',
    model,
    modelSwitchCommand,
    sessionBoundary: true
  })
}

const OMP_APPROVAL_RELEASE_EVENTS: ReadonlySet<unknown> = new Set([
  'tool_approval_resolved',
  'plan_review_resolved',
  'before_agent_start',
  'agent_start'
])

/** OMP tool_execution_start may precede the human decision; only approval resolution/new turn clears it. ask waits end with their own tool. */
function holdsOmpApproval(
  state: HookListenerState,
  agentType: 'pi' | 'omp' | 'prime-agent',
  eventName: unknown,
  paneKey: string
): boolean {
  if (agentType !== 'omp' || OMP_APPROVAL_RELEASE_EVENTS.has(eventName)) {
    return false
  }
  const previous = state.lastStatusByPaneKey.get(paneKey)?.payload
  return (
    previous?.agentType === 'omp' && previous.state === 'blocked' && previous.toolName !== 'ask'
  )
}

/** Earlier async children can emit agent_end under an open plan overlay; only review resolution/new session clears it. */
function holdsOmpPlanReview(
  state: HookListenerState,
  agentType: 'pi' | 'omp' | 'prime-agent',
  hookPayload: Record<string, unknown>,
  paneKey: string
): boolean {
  if (agentType !== 'omp' || hookPayload.session_boundary === true) {
    return false
  }
  const previous = state.lastStatusByPaneKey.get(paneKey)?.payload
  return (
    previous?.state === 'blocked' && parseOmpPlanReviewPrompt(previous.interactivePrompt) !== null
  )
}

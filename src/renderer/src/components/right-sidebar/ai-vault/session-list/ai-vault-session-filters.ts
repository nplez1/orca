import { useMemo } from 'react'
import type {
  AiVaultGroup,
  AiVaultSession
} from '../../../../../../shared/ai-vault/contracts/ai-vault-types'
import type { AiVaultSearchHit } from '../../../../../../shared/ai-vault/search/ai-vault-search-types'
import {
  filterAiVaultSessions,
  matchesAiVaultSessionKind,
  groupAiVaultSessions,
  isAiVaultSessionEmpty,
  type AiVaultSessionFilterState
} from '../../../../../../shared/ai-vault/session-display/ai-vault-session-filters'
import { nestAiVaultSubagentSessions } from '../../../../../../shared/ai-vault-subagent-nesting'
// Why: the pure filter/group/query core now lives in /shared so the mobile
// package can reuse it (Metro can't import renderer). Re-export for renderer
// import parity. Not a byte-for-byte move: tokenizeQuery gained quoted
// repo:/path: operator values (e.g. path:"/a/My Project"), which the old
// renderer tokenizer split on spaces.
export type {
  AiVaultSessionProject,
  AiVaultSessionFilterState,
  AiVaultSessionGroup
} from '../../../../../../shared/ai-vault/session-display/ai-vault-session-filters'
export {
  AI_VAULT_SESSION_FILTER_QUERY_MAX_BYTES,
  agentLabel,
  filterAiVaultSessions,
  folderLabel,
  groupAiVaultSessions,
  isAiVaultSessionFilterQueryTooLarge,
  parseVaultQuery
} from '../../../../../../shared/ai-vault/session-display/ai-vault-session-filters'

/** What the list renders: a null label is a group of rows with no header of its own. */
export type AiVaultSessionListGroup = {
  key: string
  label: string | null
  sessions: AiVaultSession[]
}

// Shared instance so a list with no sub-agent rows keeps referential identity
// across rescans and does not re-render every row.
const NO_SUBAGENT_CHILDREN: ReadonlyMap<string, readonly AiVaultSession[]> = new Map()

/** Rows that list as one, as a group room's members: placed before filters run, folded after. */
export type AiVaultRoomRows = {
  place: (rows: readonly AiVaultSession[]) => readonly AiVaultSession[]
  fold: (rows: readonly AiVaultSession[]) => readonly AiVaultSession[]
}

const keepRows = (rows: readonly AiVaultSession[]): readonly AiVaultSession[] => rows
const KEEP_ROWS: AiVaultRoomRows = { place: keepRows, fold: keepRows }

/** Browse groups title-filtered sessions; search lists hits as given, or title matches until hits arrive. */
export type AiVaultPanelListMode = 'browse' | 'search-hits' | 'search-titles'

export function useAiVaultPanelSessions(
  sessions: readonly AiVaultSession[],
  mode: AiVaultPanelListMode,
  group: AiVaultGroup,
  {
    query,
    agents,
    scope,
    sort,
    activeWorktreePaths,
    activeProjectKey,
    sessionProjectById,
    projectLabelByKey,
    sessionKind,
    hideEmptySessions,
    alwaysHideEmptySessions = false,
    showSubagentSessions,
    searchHits,
    titleFallback = null,
    roomRows = KEEP_ROWS
  }: AiVaultSessionFilterState & {
    /** Hide empty rows whatever the sidebar's setting. A hit with a text match stays: the index may
     * not have counted its turns yet, while an operator-only query lists sessions with no evidence. */
    alwaysHideEmptySessions?: boolean
    showSubagentSessions: boolean
    searchHits?: ReadonlyMap<string, Pick<AiVaultSearchHit, 'evidence'>>
    /** History to title-filter and list after the hits, when no hit matched message text. */
    titleFallback?: readonly AiVaultSession[] | null
    roomRows?: AiVaultRoomRows
  }
) {
  // Only the picker's hit filter reads hits; other lists don't recompute on a new hit map.
  const hitEvidence = alwaysHideEmptySessions && mode === 'search-hits' ? searchHits : undefined
  const matchingSessions = useMemo(() => {
    const titleMatches = (rows: readonly AiVaultSession[]) =>
      filterAiVaultSessions(roomRows.place(rows), {
        query,
        agents,
        scope,
        sort,
        activeWorktreePaths,
        activeProjectKey,
        sessionProjectById,
        projectLabelByKey,
        hideEmptySessions: alwaysHideEmptySessions || hideEmptySessions
      })
    if (mode !== 'search-hits') {
      return roomRows.fold(titleMatches(sessions))
    }
    const placed = roomRows.place(sessions)
    const listedHits = hitEvidence
      ? placed.filter(
          (session) =>
            hitEvidence.get(session.id)?.evidence != null || !isAiVaultSessionEmpty(session)
        )
      : placed
    if (!titleFallback) {
      return roomRows.fold(listedHits)
    }
    const listed = new Set(listedHits.flatMap(sessionIdentities))
    // Folded together, so a room with a member on each side still lists once.
    return roomRows.fold([
      ...listedHits,
      ...titleMatches(titleFallback).filter(
        (session) => !sessionIdentities(session).some((identity) => listed.has(identity))
      )
    ])
  }, [
    mode,
    sessions,
    query,
    agents,
    scope,
    sort,
    activeWorktreePaths,
    activeProjectKey,
    sessionProjectById,
    projectLabelByKey,
    hideEmptySessions,
    alwaysHideEmptySessions,
    hitEvidence,
    titleFallback,
    roomRows
  ])
  // Count the same deduplicated rows that each session-type choice will list.
  const { filteredSessions, counts } = useMemo(() => {
    const all = matchingSessions.length
    const subagents = matchingSessions.reduce(
      (count, session) => count + Number(matchesAiVaultSessionKind(session, 'subagents')),
      0
    )
    return {
      counts: { all, main: all - subagents, subagents },
      filteredSessions:
        !sessionKind || sessionKind === 'all'
          ? matchingSessions
          : matchingSessions.filter((session) => matchesAiVaultSessionKind(session, sessionKind))
    }
  }, [matchingSessions, sessionKind])
  // Why: a sub-agent row belongs under its parent, so it is not a top-level
  // row and must not be grouped as one. Search stays flat on purpose — a
  // query is a request for the matching transcripts, sub-agents included.
  const nesting = useMemo(
    () =>
      showSubagentSessions || mode !== 'browse'
        ? {
            roots: filteredSessions,
            childrenByParentId: NO_SUBAGENT_CHILDREN,
            hiddenChildCount: 0
          }
        : nestAiVaultSubagentSessions(filteredSessions),
    [filteredSessions, mode, showSubagentSessions]
  )
  const groups = useMemo<AiVaultSessionListGroup[]>(
    () =>
      mode !== 'browse'
        ? nesting.roots.length === 0
          ? []
          : // The results bar above the list carries the count, so this group only holds rows.
            [{ key: 'search-results', label: null, sessions: [...nesting.roots] }]
        : groupAiVaultSessions(nesting.roots, group, {
            sessionProjectById,
            projectLabelByKey
          }),
    [mode, nesting, group, projectLabelByKey, sessionProjectById]
  )
  return {
    filteredSessions,
    counts,
    groups,
    childrenByParentId: nesting.childrenByParentId,
    hiddenSubagentCount: nesting.hiddenChildCount
  }
}

// A hit and its history row share host, agent and session id; a redacted hit has no path.
// A chat also answers to its chat id, whichever of its conversations each side holds, and a
// transcript adopted into a chat since history loaded still answers to its own id.
function sessionIdentities(session: AiVaultSession): string[] {
  const transcript = JSON.stringify([session.executionHostId, session.agent, session.sessionId])
  return session.structuredSession
    ? [transcript, JSON.stringify([session.executionHostId, session.structuredSession.sessionId])]
    : [transcript]
}

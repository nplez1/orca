// `sessionSummary.*` host methods — the fold for a session that lives on this machine,
// driven by a client reading the pane from elsewhere.
//
// Additive: a host that predates them answers `method_not_found`, which the desktop
// reports as an out-of-date host. The client polls `snapshotOnHost` rather than holding
// one long call open, so a fold that outlives a relay idle window survives, and a
// reconnecting client simply keeps polling the same state.
import { defineMethod } from '../core'
import {
  sessionSummaryHostService,
  parseSessionSummaryFoldParams
} from '../../../session-summary/session-summary-host-service'
import { parseSessionSummarySessionRef } from '../../../../shared/session-summary-types'
import {
  SessionSummaryCloseOnHostParams,
  SessionSummaryOpenOnHostParams,
  SessionSummarySnapshotOnHostParams
} from '../../../../shared/rpc-contract/session-summary-params'

export const SESSION_SUMMARY_RPC_METHODS = [
  defineMethod({
    name: 'sessionSummary.openOnHost',
    permission: 'workspace',
    share: 'not-shared',
    callers: { phone: 'default-scope-host', teammate: 'refused' },
    params: SessionSummaryOpenOnHostParams,
    handler: async (params) => {
      // Why reject rather than fall back: the requesting client resolved this from its own
      // Settings → Agents. Substituting this host's choice would spawn an agent the reader
      // never picked for a session's own text — so an unusable selection fails the fold.
      const foldParams = parseSessionSummaryFoldParams(params.foldParams ?? null)
      if (!foldParams) {
        throw new Error('The requesting window did not name a usable summarization agent.')
      }
      // Why forwarded: the client holds the pane's layout, so it can name a session this host
      // has no row for. `mergeSessionRef` keeps the host's own row wherever that row names one.
      const session = parseSessionSummarySessionRef(params.session)
      return sessionSummaryHostService().open({
        paneKey: params.paneKey,
        foldParams,
        ...(session ? { session } : {}),
        // Why forwarded: a browser client can read a workspace owned by a third host, and this
        // host holds no status row for that pane — its own rows would say "local" and fold
        // where the session is not.
        ...(params.executionHostId ? { executionHostId: params.executionHostId } : {}),
        ...(params.revalidateWithinMs ? { revalidateWithinMs: params.revalidateWithinMs } : {}),
        ...(params.sameViewer ? { sameViewer: true } : {})
      })
    }
  }),
  defineMethod({
    name: 'sessionSummary.snapshotOnHost',
    permission: 'workspace',
    share: 'not-shared',
    callers: { phone: 'default-scope-host', teammate: 'refused' },
    params: SessionSummarySnapshotOnHostParams,
    handler: async (params) => sessionSummaryHostService().peek(params.paneKey)
  }),
  defineMethod({
    name: 'sessionSummary.closeOnHost',
    permission: 'workspace',
    share: 'not-shared',
    callers: { phone: 'default-scope-host', teammate: 'refused' },
    params: SessionSummaryCloseOnHostParams,
    handler: async (params) => {
      sessionSummaryHostService().close({
        paneKey: params.paneKey,
        seenTimelineCount: params.seenTimelineCount
      })
      return null
    }
  })
]

import { getAppEnvironment } from '../../shared/app-lifecycle/app-environment'
import { mapWithConcurrency } from '../../shared/concurrency/map-with-concurrency'
import {
  HOST_GRAPH_EXCHANGE_METHOD,
  HOST_GRAPH_PAYLOAD_VERSION,
  type HostGraphAdjacency,
  type HostGraphExchangeResult,
  type HostGraphHeardReport
} from '../../shared/host-graph/host-graph-contract'
import { composeHostGraph, type HostGraphAnswer } from '../../shared/host-graph/host-graph-compose'
import { HostGraphExchangeResultParams } from '../../shared/rpc-contract/host-graph-params'
import type {
  HostGraphFailure,
  HostGraphSnapshot
} from '../../shared/host-graph/host-graph-snapshot'
import type { KnownRuntimeEnvironment } from '../../shared/remote-runtime/host-catalog/runtime-environments'
import type { PairingOffer } from '../../shared/remote-runtime/pairing/mobile-relay-pairing-offer'
import {
  listEnvironments,
  resolveEnvironmentPairingOffer
} from '../../shared/remote-runtime/host-store/runtime-environment-store'
import { RuntimeEnvironmentStoreError } from '../../shared/remote-runtime/host-store/runtime-environment-store-records'
import { pairedRuntimeConnectionFromOffer } from '../../shared/remote-runtime/pairing/paired-runtime-connection'
import { sendRemoteRuntimeRequestPreferringSharedControl } from '../ipc/runtime-environments/requests/runtime-environment-preferring-shared-control'
import type { RuntimeRpcResponse } from '../../shared/remote-runtime/rpc/runtime-rpc-envelope'
import {
  FLEET_HOST_CONCURRENCY,
  FLEET_HOST_TIMEOUT_MS
} from '../runtime/orchestration/legacy-remote-home/federated-fleet-snapshot'
import { readLocalAdjacency } from './host-graph-local-adjacency'
import { getHostGraphHeardReports } from './host-graph-heard-reports'

/**
 * The client half of host discovery: ask every paired host for its adjacency, compose what comes back.
 *
 * Why nothing is persisted: the answer is other machines' claims about right now, and a cached file
 * would outlive the pairing it was read under. The caches below are the whole of the memory, and the
 * IPC layer decides when a refresh happens.
 */

/** The whole fan-out's ceiling, so one wedged host cannot hold a read open indefinitely. */
const HOST_GRAPH_TOTAL_TIMEOUT_MS = 5_000
/** How long a composed snapshot is served before the next read refreshes it. */
const SNAPSHOT_TTL_MS = 60_000
/** How long a host that does not answer the exchange is left alone; an upgrade is not imminent. */
const UNSUPPORTED_RETRY_MS = 10 * 60_000

/** The fields of a saved pairing the fan-out needs; a stored environment is assignable as-is. */
export type HostGraphPeerEnvironment = Pick<KnownRuntimeEnvironment, 'id' | 'name'> &
  Partial<Pick<KnownRuntimeEnvironment, 'source'>>

/** A paired host as the fan-out needs it: the id it is known by here, and how to reach it. */
export type HostGraphResolvedPeer = { environmentId: string; offer: PairingOffer }

export type HostGraphDriverDeps = {
  listEnvironments: () => Promise<readonly HostGraphPeerEnvironment[]>
  /** Resolves a paired host's offer, or throws when the environment is gone. */
  resolvePairing: (environmentId: string) => Promise<HostGraphResolvedPeer>
  sendRequest: (
    peer: HostGraphResolvedPeer,
    method: string,
    params: unknown,
    timeoutMs: number
  ) => Promise<RuntimeRpcResponse<HostGraphExchangeResult>>
  readOwn: () => Promise<HostGraphAdjacency>
  /** What other machines have reported to this host. A host that is only called learns the fleet here. */
  readHeard: () => HostGraphHeardReport[]
  now: () => number
}

export type { HostGraphFailure, HostGraphSnapshot }

type PeerAsk =
  | { kind: 'answer'; answer: HostGraphAnswer }
  | { kind: 'failure'; code: HostGraphFailure['code'] }

type FullAnswer = Exclude<HostGraphExchangeResult, { unchanged: true }>

type DriverState = {
  snapshot: HostGraphSnapshot | null
  /** One fan-out at a time: a burst of reads is a burst of the same question. */
  inFlight: Promise<HostGraphSnapshot> | null
  /** The last full answer per environment, so an `unchanged` reply does not drop its machines. */
  answers: Map<string, FullAnswer>
  /** When that answer arrived, so a replayed one keeps its age instead of looking current. */
  answerAt: Map<string, number>
  /** The revision each environment last answered with, so an unchanged reply is one word. */
  revisions: Map<string, string>
  /** Expiry times for hosts that answered `capability_unsupported`. */
  unsupportedUntil: Map<string, number>
}

let state: DriverState = emptyState()

function emptyState(): DriverState {
  return {
    snapshot: null,
    inFlight: null,
    answers: new Map(),
    answerAt: new Map(),
    revisions: new Map(),
    unsupportedUntil: new Map()
  }
}

/** Tests only: forget every cached answer, revision and refusal. */
export function resetHostGraphDriver(): void {
  state = emptyState()
}

/** Why a caller outside the driver needs this: a host attaching changes the fleet before the TTL does. */
export function invalidateHostGraphSnapshot(): void {
  state.snapshot = null
}

/** The last snapshot, refreshed when it is older than a minute. */
export async function readHostGraph(
  overrides: Partial<HostGraphDriverDeps> = {}
): Promise<HostGraphSnapshot> {
  const deps = { ...defaultDeps(), ...overrides }
  const cached = state.snapshot
  if (cached !== null && deps.now() - cached.refreshedAt < SNAPSHOT_TTL_MS) {
    return cached
  }
  return refreshHostGraph(overrides)
}

/** Ask every paired host, whether or not a snapshot is still fresh. */
export async function refreshHostGraph(
  overrides: Partial<HostGraphDriverDeps> = {}
): Promise<HostGraphSnapshot> {
  if (state.inFlight !== null) {
    return state.inFlight
  }
  const deps = { ...defaultDeps(), ...overrides }
  const run = fanOut(deps).finally(() => {
    state.inFlight = null
  })
  state.inFlight = run
  return run
}

async function fanOut(deps: HostGraphDriverDeps): Promise<HostGraphSnapshot> {
  const own = await deps.readOwn()
  const deadline = deps.now() + HOST_GRAPH_TOTAL_TIMEOUT_MS
  const environments = (await deps.listEnvironments()).filter(
    // Why excluded: a recipe VM is a workspace scratch host, not a machine the user owns.
    (environment) => environment.source !== 'ephemeral-vm'
  )
  const asks = await mapWithConcurrency(environments, FLEET_HOST_CONCURRENCY, (environment) =>
    askPeer(environment, { own, deadline, deps })
  )

  const answers: HostGraphAnswer[] = []
  const failures: HostGraphFailure[] = []
  const listed = new Set(environments.map((environment) => environment.id))
  asks.forEach((ask, index) => {
    if (ask.kind === 'answer') {
      answers.push(ask.answer)
      return
    }
    // Why a failed host still contributes: one dropped exchange must not shrink the fleet. What it last
    // said is replayed at its original age, so it expires on the TTL rather than on a bad round trip.
    const stale = staleAnswer(environments[index].id)
    if (stale) {
      answers.push(stale)
    }
    failures.push({
      environmentId: environments[index].id,
      name: environments[index].name,
      code: ask.code
    })
  })

  // Why the reports this host holds are answers too: a machine that only ever *calls* this one is a
  // direct pairing in the other direction. Without this a leaf that nothing asks reports an empty
  // fleet, and a hub shows a shorter list than the client it serves.
  for (const report of deps.readHeard()) {
    answers.push({
      adjacency: report.adjacency,
      heard: [],
      receivedAt: report.receivedAt,
      depth: 1
    })
  }

  pruneCachesFor(listed)

  const snapshot: HostGraphSnapshot = {
    own,
    fleet: composeHostGraph({ viewer: own.self.ref, own, answers, now: deps.now() }),
    refreshedAt: deps.now(),
    failures
  }
  state.snapshot = snapshot
  return snapshot
}

async function askPeer(
  environment: HostGraphPeerEnvironment,
  context: { own: HostGraphAdjacency; deadline: number; deps: HostGraphDriverDeps }
): Promise<PeerAsk> {
  const { deps } = context
  const unsupportedUntil = state.unsupportedUntil.get(environment.id)
  if (unsupportedUntil !== undefined && unsupportedUntil > deps.now()) {
    return { kind: 'failure', code: 'capability_unsupported' }
  }
  // Why the deadline also gates the ask: a host the budget never reaches is a host that answered
  // nothing, and waiting for it would make the whole read as slow as the slowest pairing.
  const remaining = context.deadline - deps.now()
  if (remaining <= 0) {
    return { kind: 'failure', code: 'host_unavailable' }
  }
  let peer: HostGraphResolvedPeer
  try {
    peer = await deps.resolvePairing(environment.id)
  } catch (error) {
    return { kind: 'failure', code: failureCodeOf(error) }
  }

  let response: RuntimeRpcResponse<HostGraphExchangeResult>
  try {
    response = await deps.sendRequest(
      peer,
      HOST_GRAPH_EXCHANGE_METHOD,
      { self: context.own, knownRevision: state.revisions.get(environment.id) },
      Math.min(FLEET_HOST_TIMEOUT_MS, remaining)
    )
  } catch (error) {
    return { kind: 'failure', code: failureCodeOf(error) }
  }
  if (!response.ok) {
    if (isUnsupported(response)) {
      rememberUnsupported(environment.id, deps.now())
      return { kind: 'failure', code: 'capability_unsupported' }
    }
    return {
      kind: 'failure',
      code: response.error.code === 'server_pairing_changed' ? 'peer_changed' : 'host_unavailable'
    }
  }

  const result = response.result
  // Why a peer's answer is parsed: `params` bounds what this host is asked, not what it is told.
  const parsed = HostGraphExchangeResultParams.safeParse(result)
  if (!parsed.success) {
    return { kind: 'failure', code: 'host_unavailable' }
  }
  // Why an unchanged answer reuses the stored one: the host is saying "same facts as last time", and
  // reading that as "no facts" would drop every machine it had reported from the fleet.
  if (isUnchanged(result)) {
    const previous = state.answers.get(environment.id)
    if (previous !== undefined) {
      // Why re-stamped: the revision ignores arrival times, so a host that keeps confirming the same
      // answer would otherwise let its hearsay age out here while it is still fresh there. The host only
      // serves reports inside its own TTL, so this mirrors its clock and cannot outlive it.
      const refreshed: FullAnswer = {
        ...previous,
        heard: previous.heard.map((report) => ({ ...report, receivedAt: deps.now() }))
      }
      state.answers.set(environment.id, refreshed)
      state.answerAt.set(environment.id, deps.now())
      return { kind: 'answer', answer: answerOf(refreshed, deps.now()) }
    }
    return { kind: 'failure', code: 'host_unavailable' }
  }
  const answer = parsed.data
  if (!('adjacency' in answer) || answer.adjacency.version !== HOST_GRAPH_PAYLOAD_VERSION) {
    return { kind: 'failure', code: 'host_unavailable' }
  }
  const full: FullAnswer = {
    adjacency: asOurPayload(answer.adjacency),
    // Why filtered: a report inside an answer can carry a version this build does not speak, and reading
    // it as ours would put another host's future payload into this client's fleet.
    heard: answer.heard
      .filter((report) => report.adjacency.version === HOST_GRAPH_PAYLOAD_VERSION)
      .map((report) => ({ ...report, adjacency: asOurPayload(report.adjacency) })),
    revision: answer.revision
  }
  state.answers.set(environment.id, full)
  state.answerAt.set(environment.id, deps.now())
  state.revisions.set(environment.id, full.revision)
  return { kind: 'answer', answer: answerOf(full, deps.now()) }
}

/**
 * A host that answered nothing this round keeps what it last said until that ages out.
 *
 * Why the original arrival time: the stored edges are as old as they are, so replaying them with a fresh
 * timestamp would keep a machine in the fleet for as long as the client kept asking anyone else.
 */
function staleAnswer(environmentId: string): HostGraphAnswer | null {
  const previous = state.answers.get(environmentId)
  const at = state.answerAt.get(environmentId)
  if (previous === undefined || at === undefined) {
    return null
  }
  return answerOf(previous, at)
}

function pruneCachesFor(listed: ReadonlySet<string>): void {
  const stale = new Set<string>()
  for (const environmentId of state.answers.keys()) {
    if (!listed.has(environmentId)) {
      stale.add(environmentId)
    }
  }
  // Why both maps: a host that only ever answered `capability_unsupported` has no answer to prune, but
  // its ten-minute window outlives the pairing and would keep it out of a re-added environment's fleet.
  for (const environmentId of state.unsupportedUntil.keys()) {
    if (!listed.has(environmentId)) {
      stale.add(environmentId)
    }
  }
  for (const environmentId of stale) {
    state.answers.delete(environmentId)
    state.answerAt.delete(environmentId)
    state.revisions.delete(environmentId)
    state.unsupportedUntil.delete(environmentId)
  }
}

function answerOf(
  result: Exclude<HostGraphExchangeResult, { unchanged: true }>,
  receivedAt: number
): HostGraphAnswer {
  return { adjacency: result.adjacency, heard: result.heard, receivedAt, depth: 1 }
}

/** The schema types `version` as a number; only a payload this build speaks reaches here. */
function asOurPayload<T extends { version: number }>(
  adjacency: T
): Omit<T, 'version'> & { version: typeof HOST_GRAPH_PAYLOAD_VERSION } {
  return { ...adjacency, version: HOST_GRAPH_PAYLOAD_VERSION }
}

function rememberUnsupported(environmentId: string, now: number): void {
  state.unsupportedUntil.set(environmentId, now + UNSUPPORTED_RETRY_MS)
}

function isUnchanged(result: HostGraphExchangeResult): result is { unchanged: true } {
  return typeof result === 'object' && result !== null && 'unchanged' in result
}

/**
 * Why only `method_not_found`: an older build answers that, and it is the one refusal that says the
 * host cannot answer this wire. `forbidden` says this caller may not, which a re-pair can fix at once
 * and which must not park the host for ten minutes.
 */
function isUnsupported(response: RuntimeRpcResponse<HostGraphExchangeResult>): boolean {
  if (response.ok) {
    return false
  }
  return response.error.code === 'method_not_found'
}

/** A re-pairing adds a new environment, so a saved pairing that no longer resolves is a changed peer. */
function failureCodeOf(error: unknown): HostGraphFailure['code'] {
  return error instanceof RuntimeEnvironmentStoreError && error.code === 'invalid_argument'
    ? 'peer_changed'
    : 'host_unavailable'
}

/**
 * Why lazy: it needs the app environment to resolve a path and a pairing, and this module is imported
 * by IPC registration, which loads before either exists. Every field here is called, never read.
 */
function defaultDeps(): HostGraphDriverDeps {
  const userDataPath = (): string => getAppEnvironment().getPath('userData')
  return {
    listEnvironments: () => listEnvironments(userDataPath()),
    resolvePairing: async (environmentId) => ({
      environmentId,
      offer: await resolveEnvironmentPairingOffer(userDataPath(), environmentId)
    }),
    sendRequest: (peer, method, params, timeoutMs) =>
      sendRemoteRuntimeRequestPreferringSharedControl<HostGraphExchangeResult>(
        peer.environmentId,
        pairedRuntimeConnectionFromOffer(peer.offer),
        method,
        params,
        timeoutMs
      ),
    readOwn: readLocalAdjacency,
    readHeard: () => getHostGraphHeardReports().list(),
    now: () => Date.now()
  }
}

// `dispatch-guard` — who may dispatch this issue, and only once.
//
// Why this is a script and not something a monitor remembers to do: two paths dispatch the same issue. The
// label event fires immediately; the `auto-issues` poll backstops a delivery the local webhook route lost
// (§3 fact 8, which never replays). Both read the same board, so a poll that runs while the event is being
// handled sees an unclaimed issue twice, and the cost of losing that race is a second worker on the same
// branch. Three things make "one dispatcher" true rather than likely: a mutex around the decision, a claim
// created *exclusively* rather than overwritten, and a finished marker that keeps a completed issue from
// being dispatched again on the next tick.
//
// What it owns, and why each piece is here instead of in a bot's turn:
//
//   - **the claim and its lease.** A worker that dies cannot report its own death, so a claim is a lease: it
//     expires and the item becomes dispatchable again. A live worker past the lease calls `renew`; `release`
//     is fenced by `claimId`, so a stale worker cannot delete its successor's claim.
//   - **the three caps of §10** — 4 concurrent workers, 8 turns per item, 10 worker starts per day. Spend
//     caps, not policy: 20 labels were 20 workers plus Opus rounds. A cap hit is stop cause 4, so the
//     refusal carries the same evidence-and-options shape as any other stop.
//   - **the snapshotted body and title.** Taken on first sight, *before* any cap is consulted — a label event
//     that arrives while four workers run is exactly the body a later edit would otherwise replace. The
//     template is rendered from the snapshot, never from a body the caller re-read later, and the provenance
//     stamp is sticky: re-snapshotting a stamped issue cannot un-stamp it.
//   - **the provenance refusal.** Agents share the owner's `gh` identity, so "the owner labelled it" proves
//     nothing; the stamp is what proves the issue came from the pipeline (§5). `pr-only` and the `canary`
//     are allowed.
//   - **the global hold.** One flag, read here and by `loop-step` and `merge-if-ready`, set by Hermes.
//     Pausing a bot cannot stop a botless script, so the brake has to be data the scripts read.
//
// What it deliberately does not do: write an item (`Only a bot writes items` — §3 fact 1), ask a question
// (§3 fact 4, a script's reply is refused), or invent `worker-start` flags. It claims, caps, snapshots and
// renders the template; the spawn is the caller's one documented line, or `--spawn-cmd`.
//
//   node local/dispatch-guard.mjs claim --issue 42 --label agent:auto --body-file body.md [--title "…"]
//   node local/dispatch-guard.mjs claim … --new-event            # a label event re-labelled after the fact
//   node local/dispatch-guard.mjs renew --issue 42 --claim-id 42-…
//   node local/dispatch-guard.mjs release --issue 42 --claim-id 42-… --outcome done
//   node local/dispatch-guard.mjs hold --reason "release in flight" --by Hermes | release-hold
//   node local/dispatch-guard.mjs status [--json]
//
// Exit: 0 claimed, renewed, released, or refused/failed with a report delivered (§3 fact 5: under a precheck
// errors must exit 0 carrying the error as the finding, or the lane reads as healthy); 2 usage; 3 nothing to
// do — the race's loser and a healthy poll both exit here (§9 "silence is the healthy output"). Outside
// `--precheck` a failure exits 1, so a human sees it.
//
// The store is `lib/dispatch-store.mjs` and the CLI is `lib/dispatch-guard-cli.mjs`; this file is the entry
// point and the one import path for callers and tests.
import { realpathSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { runCli } from './lib/dispatch-guard-cli.mjs'

export * from './lib/dispatch-policy.mjs'
export * from './lib/dispatch-store.mjs'

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = runCli(process.argv.slice(2))
}

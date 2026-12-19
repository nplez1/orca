# `agent:auto`, from the label to `main`

One label, one dispatcher, and a script on each side of the bot.

```
agent:auto label ──┬─ webhook rule (fast)  ─┐
                   └─ driver.py (5m backstop) ┴─→ mail ──→ workflow-monitor
                                                                 │  claim (dispatch-guard)
                                                                 │  item + activity
                                                                 │  dispatch (worker-start --item)
                                                                 │  watch · decide · re-dispatch · stop
                                                                 │  code read · reviewed · gates · PR
                                                                 └─→ merge-if-ready ──→ merge
                                          problems from every script ──→ mail ──→ monitor
                                          anything it cannot decide ──→ Hermes ──→ Nathan
```

## The division, in one line each

| Who                       | Does                                                                                                                                                                                                |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **driver.py**             | detects for every repo it reconciles (orca, homelab, pi-config): discovery, labeler provenance, priority order, the body snapshot. Mails the monitor once per phase; acts on nothing.               |
| **workflow-monitor**      | decides and drives: claim, item, one session, watch it, read the change, get it reviewed and past the gates into a PR, follow it to the merge.                                                      |
| **dispatch-guard**        | arbitrates: exclusive claim, lease, 4 workers / 8 turns / 10 starts, the global hold.                                                                                                               |
| **loop-step --mail-only** | the ticker: reads the board, mails what changed, starts nothing.                                                                                                                                    |
| **merge-if-ready**        | decides, then lands: the App's approving review for the head, then the merge. `local/merge-policy.json` enforces. Run `--enforce` with the App's `GH_TOKEN` — a human's `gh` can only self-approve. |
| **Hermes**                | the only channel to Nathan, and the decision items the monitor cannot answer.                                                                                                                       |

Two detectors is deliberate. The webhook rule fires immediately for `nplez1/orca`, the repo the local forwarder streams;
the five-minute reconciler covers all three repos and backstops a delivery the local route lost. Neither dispatches —
`dispatch-guard`'s claim is what makes that safe, and it keys every claim by **repo and issue**, so `#5` in homelab and
`#5` in orca are different claims.

## The run

1. **Tag the issue** `agent:auto`. Keep it small: this run tests the path, not the change.
2. The webhook fires, and `driver.py` sees it within five minutes — whichever is first mails the monitor.
3. **The monitor claims it.** `dispatch-guard claim` — exit 3 is the healthy refusal.
4. **The monitor writes the item** (`doneMeans: auto`, linked to the issue), dispatches one worker, links
   `dispatch:<ctx_id>`, ends its turn.
5. The worker reports; the monitor decides whether that is done, a repair, or a stop.
6. **The change gets read and reviewed**, and the verdict artifact is recorded by head SHA.
7. The PR's gates go green; `loop-step` mails the transition.
8. **`merge-if-ready` lands it** — the App approves the reviewed head first (a required review no human here
   can supply), then merges; no shadow trial, the policy enforces.
9. The merge is recorded, the item closes.

## One owner per PR

The rule is **one owner per pull request**: a PR has exactly one owner — the `workflow-monitor` item
that opened it, or a person — and it keeps that owner until it is merged or closed. Nobody else
pushes to its branch, force-pushes it, rebases it, or answers a reviewer in the owner's place. If you
did not open it you may read it, review it, and comment on it; the change itself goes through its
owner, and a worker the owner dispatches for that item acts as the owner. Acting at the owner's
explicit request is the owner acting; ownership changes only by an explicit handoff. Reviewers
review, owners change. When two things both "help", the head moves under the reviewer and every
round is against a different commit — that is what #520 cost.

This is a written rule, not an automated check: nothing stops a second agent or person from pushing
to someone else's PR branch; `dispatch-guard`'s claim only stops a second dispatch for the same
issue. See `AGENTS.md` § One owner per PR.

## Watch it

| Step      | Command                                                                               | Healthy                                         |
| --------- | ------------------------------------------------------------------------------------- | ----------------------------------------------- |
| detection | `orca-np webhooks list --bot workflow-monitor` · `orca-np webhooks calls --hook <id>` | a call, `completed`                             |
| claim     | `node local/dispatch-guard.mjs status --json`                                         | `workers: 1/4`, one leased claim                |
| item      | `orca-np bot item list --bot workflow-monitor`                                        | item `in-progress`, linked to the issue         |
| session   | the item's Activity                                                                   | `dispatch:<ctx_id>`                             |
| PR        | `gh pr list --repo nplez1/orca --search "<n>"`                                        | one PR, reviewed, artifact recorded             |
| merge     | `node local/merge-if-ready.mjs --pr <pr> --done-means auto --dry-run`                 | _would merge_, every precondition named         |
| landed    | `git log origin/main` · the item                                                      | the commit, the merge recorded, the item `done` |

## Stop it

- **One issue**: `agent:hold`. `driver.py`, `dispatch-guard` and `merge-if-ready` all refuse it.
- **Everything**: `node local/dispatch-guard.mjs hold --reason "<why>" --by Hermes`. One flag, read by the scripts —
  a botless script cannot be stopped by pausing a bot.
- **The merge only**: `local/merge-policy.json` back to `{"enforce": false, "shadow": true}`, or `--shadow` /
  `--no-enforce` on one decision.
- **One detector**: `orca-np automations disable f762ae71-74ff-4e63-9dfb-6a9ad8cff18f` (the webhook rule) or leave
  the reconciler to it. Never both off.

## Not covered by this run

- `waiting --note` wake, a cross-bot item (`--for bot:`), and a workflow dispatch on an arbitrary PR ref are unproven
  (§14).
- `gh-precheck` is still a name, not a script; the ticker is what carries the loop until it exists.

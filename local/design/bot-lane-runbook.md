# The bot lane: an issue tagged `agent:bot`, from the label to `main`

The first end-to-end run of the bot team. It exists because the software is all built — the one-click GitHub
route, the dispatch guard, the loop ticker, the merge gate — and none of it has yet carried **one issue** from a
label to a merged PR with nobody steering. `agent:auto` cannot be that test: it belongs to `driver.py` until
§13 step 6's second phase, and two dispatchers on one lane is the failure this design exists to prevent.

So the bot lane has its own label. Same machinery, no collision.

|                 |                                                                             |
| --------------- | --------------------------------------------------------------------------- |
| Label           | `agent:bot`                                                                 |
| Who picks it up | `workflow-monitor` — the only dispatcher                                    |
| Who merges      | `merge-if-ready`, enforcing (`local/merge-policy.json`)                     |
| What proves it  | an item whose Activity shows label → claim → dispatch → PR → review → merge |

## The run

1. **Tag an issue** `agent:bot` on `nplez1/orca`. Write what done means in the body: the test is the _path_, not
   the change, so keep it small — a typo, a log line, one comment.
2. The webhook fires (`issues` / `labeled`), the rule wakes `workflow-monitor` in its chat with the issue number.
3. **The monitor claims it.** `node local/dispatch-guard.mjs claim` — the claim is exclusive, leased, and capped
   (4 concurrent, 8 turns per item, 10 starts a day). A refusal exits 3 and nothing is dispatched; that is the
   healthy answer, not an error.
4. **The monitor writes the item** — `doneMeans: auto`, linked to the issue — then dispatches a worker with the
   spec the claim rendered and links the dispatch id back onto the item.
5. **The worker implements**, opens a PR, and the review round runs (Opus, per `local/pr-body-claims.mjs`).
6. **The ticker mails the transition.** `loop-step` finds the PR, mails the monitor, which records it on the item.
7. **The merge**: `merge-if-ready` — enforcing, no shadow trial. It merges only on its own recorded state: no
   global hold, `auto` disposition, clean base, a review artifact covering this head, gates 1 and 3, every
   required check green.
8. **The merger is recorded** and the item closes.

## What the monitor does, in its own turn

Run from `/Volumes/Storage/Code/orca/main` (the `loop ticker` automation already runs there):

```bash
# 1. the body, snapshotted before anything else reads it
gh issue view <n> --repo nplez1/orca --json body -q .body > /tmp/issue-<n>.md
gh issue view <n> --repo nplez1/orca --json title -q .title

# 2. the claim: caps, provenance, the lease, and the rendered spec
node local/dispatch-guard.mjs claim --issue <n> --label agent:bot \
  --title "<title>" --body-file /tmp/issue-<n>.md --json
#    exit 3 = nothing to do (claimed already, or a cap) — say so in one line and stop
#    exit 0 = claimed; the JSON carries claimId, leaseMinutes and the spec

# 3. the item, before the dispatch: the record exists first
orca bot item add --title "<title>" --done-means auto --link "issue:<n>" --json

# 4. the dispatch, from the bot's own chat so --item binds
orca orchestration worker-start --worktree new-child --agent pi \
  --name item-<n>-implement --spec-file <the claim's spec> --item <item> --json

# 5. the linkage the loop cannot make
orca bot item link <item> dispatch:<ctx_id>
```

Then end the turn. The worker's completion and every later transition arrive as mail.

## What to watch, in order

| Step         | Where                                                                               | Healthy                                         |
| ------------ | ----------------------------------------------------------------------------------- | ----------------------------------------------- |
| label → wake | `orca webhooks list --bot workflow-monitor`, then `orca webhooks calls --hook <id>` | a new call, `completed`                         |
| claim        | `node local/dispatch-guard.mjs status --json`                                       | `workers: 1/4`, one claim with a lease          |
| item         | `orca bot item list --bot workflow-monitor`                                         | the item, `in-progress`, linked to the issue    |
| dispatch     | `orca orchestration workers` (or the item's Activity)                               | one worker, `dispatch:<ctx_id>` on the item     |
| PR           | `gh pr list --repo nplez1/orca --search "<n>"`                                      | one PR, reviewed                                |
| merge        | `node local/merge-if-ready.mjs --pr <pr> --done-means auto --dry-run`               | _would merge_, with every precondition named    |
| landed       | `git log origin/main`, the item's Activity                                          | the commit, the merge recorded, the item `done` |

## Stopping it

- **One issue**: add `agent:hold`. The driver and `dispatch-guard` both refuse it, and `merge-if-ready` refuses a
  held issue.
- **Everything**: `node local/dispatch-guard.mjs hold --reason "<why>" --by Hermes`. One flag, read by
  `dispatch-guard`, `loop-step` and `merge-if-ready` — a botless script cannot be stopped by pausing a bot, so the
  brake is data.
- **The merge only**: `local/merge-policy.json` back to `{"enforce": false, "shadow": true}`, or one decision with
  `--shadow` / `--no-enforce`.

## What this run does not cover

- `driver.py` still owns `agent:auto` — that lane is unchanged by this test.
- The `waiting --note` wake, a cross-bot item (`--for bot:`), and a workflow dispatch on an arbitrary PR ref
  remain unproven (§14).
- `gh-precheck` is still a name, not a script — the poll sweep leans on the ticker until it exists.

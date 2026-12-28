# Branch tracker

**Naming, 2026-11-09:** the fork's release line was renamed `nplez1/main` → `main`, and the old `main`
— an unmaintained mirror of upstream — was retired. Entries in this file have been rewritten to the new
name; where an older entry reads oddly for the topology it was written in (a `main` that mirrored
upstream), the date on it is the explanation. `upstream/main` has always meant upstream's.

Last updated **2026-12-28** — `main` merged upstream main @ `8e1787743aa` (6,723 commits) from
`842c3763ff7` (merge base `6e11a969b9e`, rollback tag `archive/pre-sync-842c3763ff`, merge
`93cb9d0b16a`, repairs `d548a67f68d`, `9f51dd48e2d`, `6a43f8e6afd`, `713e328b55d`, `9cd872fb719`,
`20b1737136b`). **797 conflicted paths** — `both-rewrote 369, modify/delete 199, union 176,
rename-replay 26, duplicate-tail 14, duplicate-members 8, both-deleted 5` — resolved as 68 proved
paths, 89 upstream-deleted test files taken as deletions, `package.json` + lockfile centrally, 44
resolver batches and 5 re-home passes. Upstream retired the dashboard-popout family and split
several subsystems; the fork's deltas were re-homed onto the new parts. `pnpm tc`, all ratchets,
`node local/gate-lint.mjs` and `post-sync.mjs` are green on the merged tip; the early Linux lane is
dispatched on it. Decisions are in [local/sync/convergence-ledger.md](./local/sync/convergence-ledger.md)
§ "2026-12-28 sync", the narrative in [LOCAL-PATCHES.md](./LOCAL-PATCHES.md) § Sync log. Every local
PR branch sits on a pre-sync base and needs its own catch-up before it can be opened.

Previous — **2026-12-21** — `main` merged upstream main @ `6e11a969b9e` (348 commits) from
`c590622bea3` (merge base `3ab02a344c`, rollback tag `archive/pre-sync-c590622bea`, merge
`269522d52a1`, repair `cb09e336840`). **53 conflicted paths** — `both-rewrote 26, union 21,
rename-replay 5, duplicate-tail 1` — with no `package.json` conflict and one upstream rename
(`fixture-bot-panel.tsx` → `.ts`). Resolved as 6 proved paths, `pnpm-lock.yaml` regenerated, two
central config resolutions, and 44 paths in 4 area batches. Upstream added the `mistral-vibe` usage
provider, classified on the fork manifest; `pnpm tc`, oxlint and `post-sync.mjs` are green on the
merged tip. Decisions are in [local/sync/convergence-ledger.md](./local/sync/convergence-ledger.md)
§ "2026-12-21 sync", the narrative in [LOCAL-PATCHES.md](./LOCAL-PATCHES.md) § Sync log. Every local
PR branch sits on a pre-sync base and needs its own catch-up before it can be opened.

Previous — **2026-12-20** — `main` merged upstream main @ `3ab02a344c7` (1,846 commits) from
`ac05cc91c68` (merge base `9f742836168`, rollback tag `archive/pre-sync-ac05cc91c68`, merge
`9b75077972d`). **199 conflicted paths** — `both-rewrote 125, union 58, rename-replay 8,
duplicate-tail 4, modify/delete 3, duplicate-members 1` — with no `package.json` or lockfile conflict
and 11 upstream renames. Resolved as 16 proved paths, 3 modify/delete settled from
`expected-deletions.json`, `package.json` + lockfile centrally, and 178 paths in 12 area batches.
Upstream retired force-push confirmation; the dashboard-popout family stays deleted; `pnpm tc`,
localization verifiers, lint and `post-sync.mjs` are green on the merged tip. Decisions are in
[local/sync/convergence-ledger.md](./local/sync/convergence-ledger.md) § "2026-12-20 sync", the
narrative in [LOCAL-PATCHES.md](./LOCAL-PATCHES.md) § Sync log. Every local PR branch sits on a
pre-sync base and needs its own catch-up before it can be opened.

Previous — **2026-11-27** — `main` merged upstream main @ `27a700fd8d6` (441 commits) from
`e8321ad760` (merge base `3e227259249`, rollback tag `archive/pre-sync-e8321ad760`). **98 conflicted
paths** — `both-rewrote 60, union 28, duplicate-tail 3, modify/delete 3, rename-replay 3,
duplicate-members 1` — with no `package.json` or lockfile conflict and no upstream rename in the range.
Resolved in eight area batches of ≤20 paths; the three `modify/delete` paths were settled from
`expected-deletions.json` (they stay deleted, blobs re-bound). Upstream retired **Antigravity usage
reading** (`289e3c029e2`, a user-safety fix: headless `agy` runs outside ACP get Google accounts
flagged) and the fork accepted the retirement. `pnpm tc`, `post-sync.mjs` (16/18, 2 info) and
`check:code-quality:changed` (0 of 2,982) are green on the merged tip; the early Linux lane found
three reds the Mac gate cannot see and all three were fixed before the release gates. Decisions are in
[local/sync/convergence-ledger.md](./local/sync/convergence-ledger.md) § "2026-11-27 sync", the
narrative in [LOCAL-PATCHES.md](./LOCAL-PATCHES.md) § Sync log. Every local PR branch sits on a
pre-sync base and needs its own catch-up before it can be opened.

Previous — **2026-11-26** — `main` merged upstream main @ `3e227259249` (530 commits) from
`f9895f1343` (merge base `7daf01d99f3`, merge `b6bc8137f5e`). This entry is a backfill: that sync was
recorded in the convergence ledger but never here. Its decisions are
[local/sync/convergence-ledger.md](./local/sync/convergence-ledger.md) § "2026-11-26 sync"; its
conflict counts were not recorded at the time and are not reconstructed here. Three releases shipped
from this line that day (`np.60`, `np.61`, `np.62`).

Previous — **2026-11-24** — `main` merged upstream main @ `7daf01d99f3` (1,350 commits) from
`cc4fefcbaad` (merge base `0c6207e3d7`, merge `a8c508f5fb7`). **323 conflicted paths** —
`modify/delete 192, both-rewrote 75, union 42, duplicate-tail 7, rename-replay 5,
duplicate-members 2` — against an upstream delta that retired **6,116 files, 5,217 of them test
suites and their harnesses**, and moved only 15 paths. 18 paths were proved mechanically, 177
modify/delete conflicts taken as deletions (170 fork-modified test files, recorded in
`local/sync/upstream-deleted-fork-tests-baseline.json`), 10 fork-owned test-support files kept, and
106 both-modified paths resolved in nine area batches. `pnpm tc` opened at 132 errors. Decisions are
in [local/sync/convergence-ledger.md](./local/sync/convergence-ledger.md) § "2026-11-24 sync", the
narrative in [LOCAL-PATCHES.md](./LOCAL-PATCHES.md) § Sync log. Every local PR branch sits on a
pre-sync base and needs its own catch-up before it can be opened.

Previous — **2026-11-20** — `main` merged upstream main @ `0c6207e3d7` (1,425 commits) from
`1db15d9ff0` (merge base `1ce376b27e`, merge `2ed6a05ce78`). **477 conflicted paths** —
`both-rewrote 248, union 126, modify/delete 81, rename-replay 12, duplicate-tail 7,
duplicate-members 2, add/add 1`. 77 modify/delete paths and 83 fork-modified test files were settled
by the ledger, 54 paths were proved mechanically, 4 moved paths were ported by hand, and the remaining
241 were resolved in 18 area batches. Upstream moved 2,358 paths, so import re-pointing was again the
cost: `pnpm tc` opened at 1,083 errors and needed a rename-map pass plus five area passes to reach
clean. Decisions are in [local/sync/convergence-ledger.md](./local/sync/convergence-ledger.md)
§ "2026-11-20 sync", and the narrative in [LOCAL-PATCHES.md](./LOCAL-PATCHES.md) § Sync log. Every
local PR branch now sits on a pre-sync base and needs its own catch-up before it can be opened.

Previous — **2026-11-15** — `main` merged upstream main @ `1ce376b27e` (1,180 commits) from
`a992b134ff` (merge base `86ee16da9ea`). **694 conflicted paths, 824 hunks** — `both-rewrote 325,
modify/delete 182, union 166, rename-replay 10, duplicate-tail 5, add/add 4, duplicate-members 2`.
10 fork deletions and 163 upstream test retirements were settled by the ledger, 189 paths were proved
mechanically, and the remaining ~330 were resolved in seven area batches. Upstream moved ~6,900 paths
this sync, so import re-pointing rather than the markers was the cost. Decisions are in
[local/sync/convergence-ledger.md](./local/sync/convergence-ledger.md) § "2026-11-15 sync", and the
narrative in [LOCAL-PATCHES.md](./LOCAL-PATCHES.md) § Sync log. Every local PR branch now sits on a
pre-sync base and needs its own catch-up before it can be opened.

Previous — **2026-11-10** — `main` merged upstream main @ `86ee16da9ea` (426 commits) from
`24dceda182f` (merge `266cd398f34`, merge base `51c77320bc`). **281 conflicted paths** —
`both-rewrote 155, union 64, modify/delete 27, rename-replay 23, duplicate-tail 9, no-markers 2,
duplicate-members 1`. 73 paths were proved mechanically, 21 deletions were settled by the ledger (16
upstream test retirements and the 5 dashboard-popout hosts), 5 re-homes re-applied the fork's delta at
upstream's new path, and the remaining content conflicts were resolved in 13 area batches. The cost
this time was not the markers but the module moves underneath them: **~230 import specifiers across 60
files** pointed at files the merge had moved or deleted, with no conflict marker and no conflict entry,
and `tc:web` still held 84 errors once every marker was gone. Decisions are in
[local/sync/convergence-ledger.md](./local/sync/convergence-ledger.md), and the narrative in
[LOCAL-PATCHES.md](./LOCAL-PATCHES.md) § Sync log.

Previous — **2026-11-08** — `main` merged upstream main @ `51c77320bc` (1537 commits) from
`3f8bbfb269` (merge `5a02a4c8406`, merge base `0fa5dae2f9`, rollback tag
`archive/pre-sync-3f8bbfb269`). **1110 conflicted paths, 1239 hunks** —
`modify/delete 645, both-rewrote 263, union 154, rename-replay 27, duplicate-tail 17,
duplicate-members 3, add/add 1`. 197 paths were proved mechanically, 386 modify/delete settled by the
ledger and the manifest (345 of them upstream test retirements, and 22 upstream-moved source paths
re-homed onto their new owner-scoped locations), and the remaining 527 content conflicts resolved in
15 area batches. Upstream reorganised the tree into owner-scoped directories this sync, so re-homing
dominated the cost. Decisions are in [local/sync/convergence-ledger.md](./local/sync/convergence-ledger.md)
§ "Upstream owner-scoped reorganisation", and the narrative in
[LOCAL-PATCHES.md](./LOCAL-PATCHES.md) § Sync log.

Previous — **2026-11-01** — `main` merged upstream main @ `0fa5dae2f9` (459 commits) from
`01eac17153` (merge `7fea08330aa`, merge base `a903985082`, rollback tag
`archive/pre-sync-01eac17153`), plus follow-ups `62107128f7a` and `87421079c3b`. **202 conflicted
paths** — `both-rewrote 101, modify/delete 56, union 37, duplicate-tail 6, duplicate-members 2`.
24 paths were proved mechanically, 48 modify/delete settled by the manifest (43 of them upstream test
files the fork accepts as deletions), and the remaining 130 resolved in eight area batches. Decisions
are in [local/sync/convergence-ledger.md](./local/sync/convergence-ledger.md) § "2026-11-01 sync", and
the narrative in [LOCAL-PATCHES.md](./LOCAL-PATCHES.md) § Sync log.

Before that, on **2026-10-30** — `main` merged upstream main @ `a903985082` (906 commits) from
`16f49e00cf` (merge `985687d2004`, merge base `f173998203`, rollback tag
`archive/pre-sync-16f49e00cf`). **184 conflicted paths / 340 hunks** — `both-rewrote 98, union 57,
rename-replay 10, duplicate-tail 8, modify/delete 8, duplicate-members 2, add/add 1`. 38 paths were
proved mechanically, 8 deletions settled, and the remaining 138 resolved in five area batches; the 11
sidebar goldens were regenerated rather than merged. Decisions are in
[local/sync/convergence-ledger.md](./local/sync/convergence-ledger.md) § "2026-10-30 sync", and the
narrative in [LOCAL-PATCHES.md](./LOCAL-PATCHES.md) § Sync log.

Before that, on **2026-10-25** — `main` merged upstream main @ `0571e45107` (556 commits) from
`095cf32705` (merge `281cccf5a4`, merge base `57b5082404`, rollback tag
`archive/pre-sync-095cf32705`). 249 conflicted paths / 367 hunks, four to five times the previous
two syncs: `both-rewrote 167, union 47, modify/delete 23, duplicate-tail 8, rename-replay 2,
duplicate-members 1, add/add 1`. Upstream's delta is a mass comment-terseness pass plus regroupings
(`ipc/filesystem/watchers/`, `shared/jira/`, `src/main/runtime/`), which is why nearly every fork
hunk read as both-rewrote. **Every local branch now sits on a pre-sync base** — see § Base drift.
Decisions are in [local/sync/convergence-ledger.md](./local/sync/convergence-ledger.md) §
"2026-10-25 sync", and the sync log in [LOCAL-PATCHES.md](./LOCAL-PATCHES.md) names each resolution.

Before that, on **2026-10-22** — `main` merged upstream main @ `57b5082404` (268 commits) from
`c67d40f97b` (merge `05b4768249`, merge base `bbc8303b47`, rollback tag
`archive/pre-sync-c67d40f97b`). 52 conflicted paths, and no add/add this time: `union 22,
both-rewrote 20, modify/delete 5, duplicate-members 2, rename-replay 2, duplicate-tail 1`. Upstream's
delta is mostly **module reorganisation** rather than product work — the `src/main/ephemeral-vm/` and
`src/main/ipc/jira/` groupings, `jira/attachments/`, the mobile chat helpers renamed page → scroll,
the `task-page/gitlab/` group — plus an off-by-default connectors flag, growth in the English runtime
catalog and the new Brazilian Portuguese locale. The renames are what cost the time: the fork's own
flat modules, its extra Jira/board handlers and `en.json` all had to follow them with no conflict
marker pointing at them. Decisions are in
[local/sync/convergence-ledger.md](./local/sync/convergence-ledger.md) § "2026-10-22 sync", and the
sync log in [LOCAL-PATCHES.md](./LOCAL-PATCHES.md) names each resolution.

Before that, on **2026-10-21** — `main` merged upstream main @ `bbc8303b47` (418 commits) from
`43fa95b4cf` (merge `276fe47cee`, merge base `83c768d1b4`, rollback tag
`archive/pre-sync-43fa95b4cf`). 63 conflicted paths, mostly upstream product work rather than a
reorganisation: the SSH settings screen became a grouped/windowed multi-select list, the MiniMax and
GLM accounts sections became host-aware components, queued-message editing grew images, the Agent
Dashboard became a first-class view, and four lint ratchets were added. Two file pairs were
**add/add collisions** — `SshTargetList.tsx` on each side was a different component, and
`AccountsPane.test.tsx`'s MiniMax half — so read [LOCAL-PATCHES.md](./LOCAL-PATCHES.md) § Sync log
before touching either. See [local/sync/convergence-ledger.md](./local/sync/convergence-ledger.md) §
"2026-10-21 sync" for the decisions.

Before that, on **2026-10-19** — `main` merged upstream main @ `83c768d1b4` (170 commits) from
`cc42fb3b93` (merge base `fc24ac3715`, rollback tag `archive/pre-sync-cc42fb3b93`). 52 conflicted
paths, mostly upstream's own module reorganisation: the SSH tree split into
`ssh/connection/`, `ssh/targets/` and `ssh/config/`, the filesystem-watcher and runtime-environment
modules split, and the locale/markdown helpers moved to `shared/`. Fork-owned files that nobody
conflicted on had to follow those renames — see [LOCAL-PATCHES.md](./LOCAL-PATCHES.md) § Sync log for
the full list of what the merge broke without a conflict marker.

Before that, on **2026-10-18** — `main` merged upstream main @ `fc24ac3715` (628 commits) into
the release line from `12545ad17e` (merge `db746c211b`, rollback tag
`archive/pre-sync-12545ad17e`). 89 conflicted paths, and the convergence was three seams rather than
one product line: the **AI Vault parse cache moved onto upstream's SQLite database** (the fork's
JSON snapshot serializer is deleted, and the one-shot legacy importer admitted schema 6 only — the
last schema the fork's own writer produced, since upstream's JSON schemas never appeared in Orca NP's
directory; issue #214 narrowed it again to the current schema, 8, because a replayed row keeps the
older parser's semantics for a transcript that never changes again), the **sidebar row model became
upstream's object plan with its shared modules moved into `src/shared/sidebar-list/`** (the fork's
`mergeSameBranchRows` is unchanged and runs on the rendered rows), and **`setupScriptLaunchMode` was
deleted outright**, leaving the fork's `new-tab` behaviour as the only shape. See
[local/sync/convergence-ledger.md](./local/sync/convergence-ledger.md) § "2026-10-18 sync" for the
decisions and [LOCAL-PATCHES.md](./LOCAL-PATCHES.md) § Sync log for what this one cost.

The PR branches below were cut from older release lines, so every one of them now needs its own
catch-up against this merge before it can be opened — `local/open-pr.mjs` refuses a head that does
not descend from its base, and a branch whose base moved needs the new base folded in first.

**Branch measurements could not be re-taken in this worktree.** The PR-bound branches are not
fetched here, so `node local/branch-status.mjs` reports each one's delta as `not local` while still
reading its fork SHA and PR state from the network, and the merge-base/behind figures below are still
the 2026-10-13 measurements. Fetch a branch (`git fetch origin <branch>:<branch>`) before trusting its
delta; the merge moved the shared ancestor, so every branch's behind-count has grown by this sync's
311 commits plus the fork's own.

The live table — SHAs, whether the fork has each branch, each branch's own delta, and its PR state —
is generated, not kept by hand. The inventory comes from the refs (`refs/heads/nplez1`,
`origin/nplez1/*`, and the fork's own heads), so a branch that exists is in the report and a listed
branch that was deleted is not; the few upstream-bound branches, which no ref here describes, are the
one named list left, and a name in it that matches no ref is reported. PR state is read from both
`nplez1/orca` and `stablyai/orca`.

```bash
node local/branch-status.mjs               # local refs, the fork's refs, both repos' PR state
node local/branch-status.mjs --local-only  # offline: refs and deltas only
```

Run it first. This file records what that script cannot know: **why each branch exists, what it
depends on, and what is blocking it.** If the two disagree, the script is right.

## Rules that keep this from rotting

- **Where a PR goes is a decision, not a default.** Unless upstream is asked for in so many words,
  a PR opens against this fork (`nplez1/orca`) with base `main` — the fork's default branch.
  `stablyai/orca` is the target only for the upstream-bound branches listed below, and only when
  that is what was asked for. `node local/open-pr.mjs` applies the default and requires an explicit
  `--upstream` to leave the fork.
- **A PR's head must descend from its base.** `main` names a different line on each remote: the
  fork's own line is `origin/main`, upstream's is `upstream/main`. A head cut from `upstream/main`
  and opened against `origin/main` reads as a small diff locally, but the PR then carries every
  fork-only patch as a reversion. Fork PRs are cut from `main`; the upstream-bound branches
  below are cut from `upstream/main`, which is the base they are opened against. `open-pr.mjs`
  refuses the mismatch instead of letting review find it.
- Upstream-bound PR branches are cut from `upstream/main`, **never** from `main`. That is
  what makes it impossible for a fork-only patch to leak into an upstream-bound PR.
- A `local(...)` commit is refused on any branch that is **not on `main`'s own line**
  (`.husky/commit-msg`). The test is lineage, not the branch name and not the fork's current tip:
  a fork PR branch descends from a commit on that line and is allowed however far behind it is, and
  `main` itself is allowed. On an upstream-bound branch the same hook refuses a `local(`
  subject, and also refuses a commit staging a fork-owned path (`local/**`, `.agents/skills/**`,
  `LOCAL-PATCHES.md`, …) under any subject, because the subject prefix is a convention a squash does
  not carry. The hook only runs on a tree that carries it: a clean upstream checkout has no
  `.husky/commit-msg`, and husky exits 0 when a hook file is absent, so this is the earlier stop and
  not the only one — `open-pr.mjs --upstream` is the other. If it fires, switch branches — do not
  bypass it.
- A fork-only patch may only touch files that no PR branch owns. `package.json` and the
  rebuild-and-relaunch script are the current examples; see [LOCAL-PATCHES.md](./LOCAL-PATCHES.md).
- One commit per topic on a PR branch, message in the repo's conventional style, and the branch must
  typecheck on its own (or its parent must be named below).

## Dependency graph

```text
upstream/main
├── fix/cli-symlink-world-readable          ← PR #20813 (closed 2026-10-16)
├── fix/copilot-background-work
├── fix/repo-catalog-connection-fence
├── fix/claude-codex-enterprise-accounts
├── feat/copilot-usage
├── feat/deepseek-usage
├── feat/fireworks-usage
├── feat/startup-service-ordering
├── fix/agent-status-routing-readiness
└── feat/worktree-scan-cache-persistence
    └── fix/terminal-session-reconnect
        └── feat/startup-worktree-hydration

main  ── this fork's own line: everything above, plus fork-only patches
                └── nplez1/Hide-hosts
                └── nplez1/Bundled-Skills-Target
                └── nplez1/issue-151
```

`nplez1/Bundled-Skills-Target` carries fork issue #99 plus the install half of #94: the published
skill stubs resolve `orca-np`/`orca-np-dev` instead of a bare `orca`, managed PTYs export
`ORCA_CLI_COMMAND`, and the install/update rail plus the freshness lock source name `nplez1/orca`
while still recognizing `stablyai/orca`. It is fork-only by design — upstream publishes the
upstream names — so it lives in [LOCAL-PATCHES.md](./LOCAL-PATCHES.md) § `local(skills)` and must land
on `main` before its content reaches any build, because the pin is the build's own commit.

The three-deep chain is real, not cosmetic: `startup-worktree-hydration` needs the
`WorktreeApi.listCached` method that `worktree-scan-cache-persistence` adds **and** a store action
that `terminal-session-reconnect` adds. Splitting it further would mean duplicating code to hide the
dependency, so the three want to land in that order.

## Retired — archived and deleted, 2026-10-27

**The policy, and why it replaced the old one.** Branches were once kept near-upstream-ready so a fix
could be offered to `stablyai/orca` on demand. That cost every sync: a branch 2,800 commits behind is
not "ready", it is a snapshot, and the ready state decays faster than anyone maintains it. The fork's
rule is now the opposite — **no branch is kept upstream-ready.** If upstream work is wanted, it is cut
**fresh from `main`**, because the code that lands there is the only version worth offering; an
old branch is a source of ideas, never a base.

So a branch with a merged PR is deleted once the PR merges, and a branch with no open PR and no plan to
open one is deleted. **Nothing was deleted without an archive tag first**, pushed to `origin`, so
"retired" here means "unreferenced by a branch", never "gone":

```bash
git tag -l 'archive/2026-10-27/*'                                                            # 28 tags
git push origin refs/tags/archive/2026-10-27/nplez1-beachball:refs/heads/nplez1/beachball   # restore
git branch nplez1/beachball refs/tags/archive/2026-10-27/nplez1-beachball                    # restore, local
```

Where the tag sits: the branch tip, except `nplez1/AI-Prompts`, where the local tip carried a commit the
PR never got (`5cd608f2f0`), so the tag points at that superset.

**Zero-loss deletions** — the PR merged and the branch tip equals the PR head (`headRefOid`), so the
content is in `main`:

| Branch                                                    | Why it was safe                                             |
| --------------------------------------------------------- | ----------------------------------------------------------- |
| `nplez1/Session-Summary`                                  | PR #180 merged 2026-10-25, tip `85d16aaaa1` = PR head       |
| `nplez1/pi-osc52-clipboard-over-paired-client`            | PR #131 merged 2026-10-18                                   |
| `nplez1/docs/fork-differences`                            | PR #142 merged 2026-10-19                                   |
| `nplez1/ci-nightly-unblock`                               | PR #186 merged 2026-10-27                                   |
| `nplez1/feature-empty-tabs-state-closing-all-tabs-should` | PR #185 merged 2026-10-25; the remote ref was already gone  |
| `nplez1/fix-tag-mirror-token`                             | its single patch is already in `main` (empty residual diff) |
| `nplez1/hunt-vitest-nonexit`                              | zero own commits — it pointed at an upstream commit         |
| `docs/actions-enablement-check`                           | PR #174 merged 2026-10-24                                   |

**Archived with unlanded content** — recoverable, and the tag is the record. None of these is a base for
anything; re-cut from `main` if the idea is wanted again.

| Branch                              | Own work                                   | Note                                                                                                                                                                                   |
| ----------------------------------- | ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `nplez1/AI-Prompts`                 | 3 commits, 26 files, +517/−283             | PR #184 **closed** unmerged: "one place for every model-facing prompt". It creates `src/shared/ai-prompts/**`, which `main` does not have — the one retirement with real unlanded code |
| `nplez1/Agent-Dash-Improvements`    | 150 commits, 1,630 files, +102,957/−12,663 | 4,421 behind; the dashboard it built ships in `main` (§ 5.4)                                                                                                                           |
| `nplez1/Agent-Dashboard`            | 58 commits, 550 files, +25,987/−2,169      | 5,632 behind, same subsystem                                                                                                                                                           |
| `nplez1/History-Filter-Agents`      | 91 commits, 814 files, +34,135/−3,183      | 5,193 behind                                                                                                                                                                           |
| `nplez1/Show-in-Finder`             | 73 commits, 633 files, +27,538/−2,774      | 5,417 behind                                                                                                                                                                           |
| `nplez1/beachball`                  | 50 commits, 547 files, +25,839/−2,408      | 5,632 behind; never adopted                                                                                                                                                            |
| `nplez1/automations-create-by-desc` | 1 commit, 66 files, +3,467/−526            | PR #110, never opened against `main`; 2,531 behind                                                                                                                                     |
| `nplez1/automations-project-scope`  | 1 commit, 10 files, +591/−8                | PR #109, same                                                                                                                                                                          |
| `nplez1/host-routed-github-panels`  | 4 commits, 17 files, +425/−29              | upstream's own `fix/host-routed-github-panels` still mirrors in the fork, which is the better base                                                                                     |

The twelve **upstream-bound** branches are gone too — `fix/cli-symlink-world-readable`,
`fix/copilot-background-work`, `fix/repo-catalog-connection-fence`,
`fix/claude-codex-enterprise-accounts`, `fix/terminal-session-reconnect`,
`fix/agent-status-routing-readiness`, `feat/copilot-usage`, `feat/deepseek-usage`,
`feat/fireworks-usage`, `feat/worktree-scan-cache-persistence`, `feat/startup-worktree-hydration` and
`feat/startup-service-ordering`. All twelve sat on `560c42e1d1`/`615b1370fb`, ~2,800 commits behind, and
none was ever opened. Two things to know if one is ever resurrected: the three `feat/*-usage` branches
(70–80 files, ~3k insertions each) are the **predecessors** of the provider work § 5.3 re-architected into
`main`, so re-cutting from `main` is strictly better; and `fix/claude-codex-enterprise-accounts` (12
residual files, +1,220/−5,833) predates § 6.4's adoption of upstream's Claude spend cap, so it is a
history of the code that item deletes, not a source for it.

**Deliberately kept:** `main`, `nplez1/Fork-Opt` (PR #187), and the three `backup/*` refs
(`backup/nplez1-main-pre-sync`, `backup/BUG-Remote-Host-History-r19`,
`backup/jira-sprint-assignment-pre-rebase`). The backups are pre-sync and pre-rebase snapshots — deleting
a safety ref to tidy a branch list is the worst trade available, so they stay.

Every `### <branch>` section below is now historical unless the table above says otherwise.

## Base drift — recorded, not fixed

**2026-10-25:** after the `0571e45107` merge, **no local branch contains it** — every one needs a
catch-up merge of `main` before `local/open-pr.mjs` will accept it. Measured with
`node local/branch-status.mjs --local-only` plus `git merge-base <branch> main` (PR state was
not read; run without `--local-only` for it):

- `nplez1/AI-Prompts` on `ad57148cf6`, `nplez1/Session-Summary` on `204984546d` — one and six
  commits behind the pre-sync tip, so this sync is essentially the whole catch-up (563 and 568
  behind `main`);
- `nplez1/docs/fork-differences` on `3dbea1c247` (2026-10-19, 1466 behind);
- `nplez1/pi-osc52-clipboard-over-paired-client` on `f9363b970c` (2026-10-17, 2116 behind);
- `nplez1/fix-tag-mirror-token` and `nplez1/hunt-vitest-nonexit` on `bb043b9724` (2026-10-15, 2523
  behind; `hunt-vitest-nonexit` has no own delta);
- `nplez1/automations-project-scope` (`#109`) and `nplez1/automations-create-by-desc` (`#110`) on
  `cf26a17b7a` (2026-10-13, 2529 behind) — by the local refs; the 2026-10-15 entry below recorded
  `bb043b9724`, so the fork's copies may be newer than this clone's.

Every other tracked branch is `not local` in this clone, so its base was not measured.

**2026-10-16:** the same two fork PRs (`#109`, `#110`) are still open and now sit two syncs behind:
they were cut before the 2026-10-15 sync, and `main` has since moved to `ae9db02137` plus
this sync's repairs. Neither was rebased. `#20813` and every unopened branch below are where the
2026-10-13 measurements left them — re-measure rather than trusting a figure in this file.

**2026-10-15:** two fork PRs are open against `main` and were cut before this sync, so they now
sit on `bb043b9724` and need a catch-up merge before they can be updated — `#109`
(`nplez1/automations-project-scope`) and `#110` (`nplez1/automations-create-by-desc`). `main`
itself moved to `79d7351d64`; a PR head that does not descend from it is refused by
`local/open-pr.mjs` rather than reviewed.

After the 2026-10-13 sync, **every PR-bound branch still sits on a pre-sync base** — none of them
was rebased this time either. `#20813` is open and was deliberately left where it is; the rest are
unopened. Measured by merge-base against `upstream/main` on 2026-10-13:

- the **seven PR-bound branches** (`fix/cli-symlink-world-readable`, `fix/copilot-background-work`,
  `fix/repo-catalog-connection-fence`, `fix/claude-codex-enterprise-accounts`, `feat/copilot-usage`,
  `feat/deepseek-usage`, `feat/fireworks-usage`) sit on `560c42e1d1`, **2818 commits behind**;
- the **five deliberately-left ones** (`feat/worktree-scan-cache-persistence`,
  `fix/terminal-session-reconnect`, `feat/startup-worktree-hydration`,
  `feat/startup-service-ordering`, `fix/agent-status-routing-readiness`) sit on `615b1370fb`,
  **2912 commits behind**.

The two merge-bases have not moved since 2026-10-01 — the branches really are untouched, only the
behind count grows (1141→2818 and 1235→2912 across four upstream syncs).

Re-measure rather than trusting those numbers (`node local/branch-status.mjs`, and merge-base against
`upstream/main` for the behind count, which that script does not print). `origin/main` was
fast-forwarded to the new base (`a5601375d4`) at push time in this sync, so it is no longer the thing
holding the seven PR-bound branches back — their own base is.

**Five branches were deliberately left on the pre-sync base**, all unopened:

- `feat/worktree-scan-cache-persistence` → rebase onto `origin/main`
- `fix/terminal-session-reconnect` → rebase onto `feat/worktree-scan-cache-persistence`
- `feat/startup-worktree-hydration` → rebase onto `fix/terminal-session-reconnect`
- `feat/startup-service-ordering` and `fix/agent-status-routing-readiness` → independent, rebase onto `origin/main`

**The trap:** the three chained branches must be rebased **parent first**. Each child's diff is
measured against its parent, so rebasing a child onto `main` would attribute the parent's files to it
and corrupt both the diff and the PR.

This is not urgent — none of the five is open, and the plan is not to open them until #20813 lands.
Run `node local/branch-status.mjs` for the current numbers rather than trusting a SHA written here.

## Branches

### nplez1/HostMeshRoutes — a mesh member publishes where it is, and a dead path fails over

- **Why:** three complaints from a real fleet. One machine reported **77 active links**, because an unredeemed
  pairing offer counted as a link and the mesh mints one per failed reverse offer. `Win ↔ M3` was joined one way with
  nothing that could repair it: a pairing row holds the single endpoint the pair was made on, so a machine that
  changed networks (a tailnet switched off is the everyday case) cannot announce a new address over the path that
  died. And the `Default`/`Mesh` chips sat taller than the labels beside them.
- **Shape:** `endpoints` is published in both directions of every sync and in offers (`endpointCandidates` was
  declared, always empty, and read by nobody); a receiver records what a _member's_ request carried, which is what
  makes the one-way case repairable; routes are kept per member, merged, capped at four with one slot reserved for an
  address the report leaves behind and one for a tailnet address; a failed dial is retried on those routes, each
  probed with the pairing's own credential, and the winner is adopted by rewriting only the row's endpoint — keeping
  the device token and `pairingRevision` — and dropping the pooled transport. Tunnel, access-link and
  managed-deployment rows are never moved. Expired offers are dropped from the count and swept, limited to the rows
  the peer index records. See [`local/design/host-mesh.md`](./local/design/host-mesh.md) § "Finding a member after it
  moves".
- **Base:** `main` at `830852634b4`.
- **Verified:** full unit gate at `bdae757f88` — PASS, 13240 passed, 0 failed (required: `src/shared/**` is a global
  input); `pnpm check:changed` 42/42; mesh suite 158 tests across 12 files, including `host-mesh-route-paths.test.ts`
  (the real credential probe against a socket that rejects the wrong token) and a sync-request route test that fails
  when the recording is removed — checked by removing it. The pairing-row rewrite is charged to
  `config/main-blocking-helper-baseline.fork.txt` with its reason.
- **Review:** gate 2 by `claude/opus`, high. R1: 1 BLOCKER (the receiver stored none of a caller's endpoints, so the
  one-way case — the bug being fixed — was not repairable), 5 SHOULD-FIX, 4 MINOR, 3 NIT. R2 fixed all of them but
  introduced one BLOCKER of its own: the fixed-endpoint guard was wired but never called, so a tunnel row could be
  rewritten and its sidecar then dropped. R3 fixes that plus three MINORs, all test-pinned. **R3 was not re-reviewed**
  — a third round needs the owner's approval — so the reviewed revision is R2 and the guard fix is covered by tests
  rather than by review.
- **Lint gate red (2026-11-27), and the surface it found:** `check-host-mesh-upstream-seams` failed on the chip/actions
  commit `d423d627dd4` — `runtime-server-row.tsx` at 21 lines against a budget of 2, plus three upstream files it did
  not declare (`mobile.ts` 9, `runtime-server-row-menu.tsx` 3, `ServerListRow.tsx` 2). Fixed in
  `7666b4e7584` by moving the dialog state and dialogs into the fork-owned affordance (a module store, since the menu
  and the chip slot are two slots of upstream's row) and the expired-offer predicate into
  `host-mesh-runtime-grants.ts`: 4 upstream files / 11 lines, every declared seam within budget, lint gate 55/55 and
  `pnpm check:changed` 42/42 locally, and the `rowAffordance` fixture re-shot through the row's real element. That
  commit changes renderer code inside the reviewed range, so the PR body's review claim is accurate only through R2;
  a delta round is the owner's call. `LOCAL-PATCHES.md` § `local(lint)`: the mesh row's upstream surface carries the
  reasoning.

### nplez1/issue-481 — a pi pane holds armed work before its first turn (fork issue #481)

- **Why:** #481 reported a pane with an armed `/loop` that showed `done` and never the scheduled-work
  badge, and named the missing `loop:state` subscription as the cause. That subscription had already
  landed (`53551610c98`, PR #449); the report reproduces at HEAD through a seam no channel reaches — the
  lane could only hold a row that already existed. A pane with no turn has only the `session_start`
  placeholder, which is an identity-only record while its transcript exists and a `sessionBoundary` row
  otherwise, and both refused the fold. So arming a loop at a fresh idle prompt, or restoring one with a
  resumed session, published `scheduled_work` and moved the row not at all.
- **Shape:** a restatement that states armed work may open a row over the placeholder and drops the
  inherited boundary flag; the listener records that the hold opened on a placeholder
  (`piHoldOpenedOnPlaceholderPaneKeys`) and restores the flag when the last job stops, so an idle pane
  does not settle as a completed turn; the normalizer records and folds before the boundary stamp, so an
  armed `session_start` publishes the hold itself; and the re-check now also runs a 5-minute discovery
  cadence while a home answers but nothing is held, which finds an older `/loop` that answers the list
  and emits nothing. A build serving neither channel still arms no timer. The reader moved to
  `agent-status-scheduled-work-roster-source.ts` to stay inside the emitter's `max-lines` budget.
- **Base:** `main` at `ba78b1e9ad7`, one commit rebased onto it (no file overlap with the commits it
  crossed: #500's pane-ownership lane, #497's empty-tabs work, the host device-row retirement).
- **Verified:** 25 tests in `src/main/pi/agent-status-scheduled-work.test.ts` (the real generated
  extension driven into the real listener), 401 across the pi and listener suites; `pnpm tc` clean;
  `check:code-quality:changed main` clean; `local/gate-lint.mjs --fast` 16/16 (the fork-comment ratchet
  back at exactly its 4843-line baseline); unit gate PASS on the head (`src/shared/**` is a global
  input). Reviewed by `claude/opus`, high: R1 (3 SHOULD-FIX, 1 MINOR, 2 NIT), delta on R2 (2 SHOULD-FIX
  — the placeholder memory on the `session_start` path, and a real turn not clearing it), delta on R3
  clean; the remaining MINOR and NITs are recorded in the PR body.

### nplez1/New-Loop-Job-Support — a pi pane reads its own scheduled work (pi revamp follow-up, PR #449)

- **Why:** pi-config's `/loop` and pi-subagents were revamped into one `manage_schedules` roster over two
  homes — live loops that re-enter the session, cold jobs that spawn a subagent — with pause/resume,
  bounds (`maxRuns`/`until`) and one-shots. Orca's pi status lane, which holds a finished turn as
  `working` + `monitoring` while scheduled work is armed, still read the roster by the old rules, so
  three shapes were wrong: a paused loop stays listed with no `nextAt` and pinned the pane to
  monitoring for the rest of the session; a loop armed, paused or cancelled between turns published
  nothing the lane subscribed, so the pane read `done` with work armed; and a job whose bound was
  reached, or a spent one-shot, kept holding until the 60s poll.
- **Shape:** the reader takes the extensions' own "can this still fire" predicates (`paused`,
  `enabled: false`, `maxRuns`, `until`, a spent live one-shot) instead of treating presence as a
  claim, and the lane subscribes `/loop`'s `loop:state` — the armed set it publishes itself once per
  real change — beside the two pi-subagents events. Still fail-safe: a channel nothing answers posts
  no field and holds nothing, and nothing is inferred from tool calls.
- **Base:** `main`, rebased onto `5ad2b7bd33d` immediately before the PR (`git range-diff` reports all six
  commits `=`, so the reviewed R1/R2 patches are the ones on the branch and no resolver hunk needed a
  re-check).
- **Verified:** 19 tests in `src/main/pi/agent-status-scheduled-work.test.ts` (the real generated
  extension driven into the real listener), 101 across the pi lane; `tc:node` clean; format, oxlint,
  typecheck and changed-code quality clean. `check:changed`'s two remaining failures
  (`direct-link-open-ratchet`, `main-blocking-api-ratchet`) are pre-existing baseline drift in files
  this branch does not touch. Gate 1 not required — no global input (`src/main/pi/**` plus a
  fork-owned `.md`). Gate 2: reviewed by `claude/opus`, high — R1 (1 SHOULD-FIX, 2 MINOR, 2 NIT, all
  fixed), delta on R2 clean, delta on R3 (2 MINOR, both fixed). The SHOULD-FIX is the reason the bound
  tests are cold-only: a second round on R1 escalated the mid-fire release the first round had called
  MINOR, and it was right — `/loop` moves `runs` when it arms the fire and starts the turn afterwards,
  so judging a bound on the live home released the pane for exactly the gap the hold exists to cover.

### nplez1/issue-358 — the fold reads prose, not the tool log (fork issue #358, PR #363)

- **Why:** the session-summary fold was handed one line per tool event, and every tool call is _two_
  events — the call and the result that names it. On three real transcripts from this machine tool
  text was 72–84% of the retained fold input while the prose the summary is built from was 12–19%,
  and the timeline was model output that cost up to ten entries of output tokens per chunk and could
  be reworded by a re-fold.
- **Shape:** the digest now carries what a tool event _is_ (`kind`, the `pair` id shared by a call and
  its result, `label`, `failed`, `outcome`, `failureLine`), and a new render plan collapses a run of
  calls into one burst line while keeping every failure expanded. Paging still returns event ranges —
  `foldedThrough`, `sourceIndex` and `chunkCacheKey` are untouched — but its line budget counts
  rendered lines, which is what takes a 512-event session from five calls to one. The timeline is now
  a projection of the facts plus programmatic `markers`, with ids from `(kind, sourceIndex)`, so a
  re-fold is idempotent; the extract and the report prompt both lose their timeline. `STORE_VERSION`
  3 → 4, and `timelineBase`/`SESSION_SUMMARY_TIMELINE_MAX_ENTRIES` are gone with the bound they served.
- **Base:** `main`. Rebased onto `f379fb32908` (#361) before the PR.
- **Verified:** measured 94.4 → 18.9 KB, 66.6 → 23.4 KB, 65.4 → 14.0 KB and 5/3/3 chunks → 1/1/1;
  `pnpm tc` clean; 875 focused tests; `check:code-quality:changed` clean; unit gate PASS on the head
  (the diff touches `src/shared`). Reviewed by `claude/opus`, high: R1 (2 SHOULD-FIX fixed — parallel
  calls double-counted, bare-exit failures not expanded), delta clean on R2; the four remaining MINORs
  are recorded in the PR body.

### nplez1/issue-352 — pi's folder-trust prompt blocked a new worktree (fork issue #352, PR #353)

- **Why:** the first pi launched into a brand-new worktree blocked on pi's interactive “Trust project
  folder?” dialog, so an orchestrated launch (`worktree create --agent pi`, `agent launch`, the
  `agent:auto` driver) stalled with nobody to answer it. Pi gates project-local resources (`.pi`
  settings and extensions, a project `.agents/skills`) on a decision stored per canonical path in
  `~/.pi/agent/trust.json`, so a child worktree prompts even under a trusted parent — and every
  worktree here carries `.agents/skills`, which is one of the gated resources.
- **Shape:** pi's own `--approve` (per run, persists nothing) is spliced into the launch command at PTY
  spawn in `spawn-options-assembly.ts`, gated by `preTrustsAgentLaunch` — the same decision that writes
  the other agents' trust artifacts — and narrowed to a worktree whose root holds the agent's start
  folder. The once-per-repository consent prompt gained `agentLaunchDependsOnWorkspaceTrust`, so it
  asks for an agent whose launch _reads_ the answer, not only for one whose trust Orca pre-writes;
  without that, pi would have gone from “pi asks every time” to “nobody asks”.
- **Base:** `main`, the fork's release line and default branch. `local/open-pr.mjs` defaults to it —
  no `--base` needed. (Corrected 2026-11-10: this entry was written while the driver still pinned the
  retired `nplez1/main`, and #353 was opened against `main` before the two branches were reconciled.
  The driver now refuses to run if the repository default no longer matches its pinned base.)
- **Verified:** `pnpm tc` clean; focused suites green (19 spawn/argv + 6 renderer-prompt);
  `check:code-quality:changed` clean; unit gate PASS on the head. Reviewed by `claude/opus`, high: R1
  (1 SHOULD-FIX fixed), delta clean on R2; `claude/fable`, medium: R1 clean, its 4 MINORs recorded in
  the PR body as known fail-closed limits.

### nplez1/issue-314 — the unit shard verdict's file set (fork issue #314)

- **Why:** `local/check-unit-shard-verdict.mjs` judged a shard by its Vitest JSON report alone, and a
  worker that dies takes its file out of that report — so a crashed or truncated shard read green while
  it gates the nightly and every release. It also let _any_ tolerated unhandled headline explain a
  failed shard, and `local/nightly-linux-known-red.json` tolerates a node-runtime pool crash.
- **Shape:** `--assignment ci-shards/unit-assignment.json` — the manifest `TimingSequencer` writes from
  the same plan it hands Vitest — fails any assigned file the report omits and any file the report names
  that the shard was not assigned, paired by the longest shared `/`-bounded suffix so a downloaded
  artifact's `/home/runner/…` paths still pair. `runId`/`runAttempt` guard staleness. `unhandledErrors`
  entries may declare `"explainsFailure": false`, which the pool-crash entry does, so a crash fails the
  shard unless an absorbed known red accounts for the exit. `unit-shard-verdict-contract.test.mjs` pins
  the workflow's exact verdict command.
- **Verified:** `pnpm tc` clean; the focused suites; `check:code-quality:changed` clean; unit gate PASS
  on the head (`47269 passed; 0 failed`); shards 1, 3, 8 and 12 of nightly `42625461117` replayed green
  against their real assignments, and shard 4 of `42218349740` still reds on its own test.
  Reviewed by Opus 5.5, high: R1 clean after 1 SHOULD-FIX, 4 MINOR and 4 NIT, delta clean on R2.

### nplez1/bug-a-windows-workspace-whose-checkout-folder-ca — issue #275

- **Why:** on Windows a checkout folder that could not be deleted (the reported case: a debug build
  running out of the worktree, holding file handles) left the workspace on **Deleting** for an
  unbounded time and then produced a failed row that told the user the folder was “no longer a Git
  worktree” while Git still listed it. Waiting indefinitely on a folder delete is not acceptable.
- **Shape:** four changes, all on the failed-delete tail. `restore` in
  `runtime-file-watcher-removal.ts` is now bounded by its own 15 s budget instead of awaiting a
  native watcher install on the locked tree forever (the actual hang). `removeHostCheckout` keeps the
  `.git` marker when a child delete stays locked and throws a `LeftoverCheckoutFolderError` naming the
  blocking file, so `removeWindowsCheckout` can let Git release the registration (`worktree remove`
  drops the administrative entry before it walks the folder) and return a `LeftoverCheckoutFolder`
  instead of failing — the workspace is removed, the folder is the user's problem, and the warning
  reaches the renderer through the new `RemoveWorktreeResult.warning`. `runUnderWorktreeDeleteLimit`
  gained a bounded queue wait and abort support so two wedged deletes cannot block every later delete
  for the session. Verified against the code at `6468b90d871`; F1's “five full walks plus ten Git
  calls” premise was wrong — a stalled pass now throws before it authorizes, so a locked folder costs
  one authorization, not five.
- **Not done, deliberately:** the “queued row says waiting for another delete” state and a UI cancel
  button from fix direction 3. Both are new IPC/renderer surface; the queue is bounded by a timeout
  that reports a retryable error instead, which is what removes the unbounded wait.
- **Verified:** `pnpm tc:node` / `tc:web` / `tc:cli`, `check:code-quality:changed main`
  (0 findings), `oxlint` on every changed file, and 171 tests across the 14 removal-path files
  (`host-checkout-removal`, `worktree-delete-limit`, `runtime-file-watcher-removal`,
  `windows-worktree-removal-leftover`, `worktrees-background-removal`, `worktrees-removal-recovery`,
  `worktrees-remove-archive-hooks`, `runtime-failed-local-worktree-removal`,
  `runtime-interrupted-local-worktree-removal`, `worktree-failed-removal`,
  `worktree-removal-real-git`, `worktree-background-removal`,
  `worktree-background-removal-records`, renderer `worktrees-background-removal`) — 150 pass,
  21 skipped (the Windows-only real-Git cases).
- **Review round 1** (Opus 5.5, high, on R1): three blocking findings, all fixed in R2 —
  (a) the clean check ran on every pass, so a non-force delete's second pass read Orca's own
  deletions as uncommitted changes and failed with a dirty error instead of the warning; the check
  now runs once, before any child is deleted. (b) the leftover `git worktree remove` had neither
  `GIT_ASK_YESNO` stripped nor the abort signal, so a prompt could stall exactly the call the fix
  exists to bound; `removalGitEnv` moved to `worktree-operation-options.ts` and both are passed.
  (c) the restart-resume path discarded the leftover warning and then threw
  `unregisteredFolderRefusal`; it now skips that assertion when Git already released the
  registration. Also took two MINORs: `finishAcceptedWorktreeRemoval` no longer lets the finish-time
  warning overwrite the acceptance one, and the comments state what the delete observes rather than
  an unverified claim about Git's internal order.
- **Still open, and in the PR body:** the removal that _holds_ a slot is still unbounded (the queue
  wait is not), mobile's delete reply ignores `warning`, and nothing here was reproduced on Windows.
- **Not verified on Windows:** no Windows host was available, so the platform-specific claims are
  read from the code and covered by mocked-fs tests, not reproduced. See the issue's § Verification.
- **Base:** merged `main` @ `0f81cd7f350` (PR #276, project-folder relocation) after the PR
  opened. Auto-merge, no conflict and no resolution hunk (`--remerge-diff` empty), and no file
  overlap with this branch's changes.

### fix/cli-symlink-world-readable — PR #20813, closed 2026-10-16 without a review

- **Why:** macOS published the privileged `/usr/local/bin/orca` shim as `0700`, so `readlink` failed
  and Settings → CLI registration crashed with `EACCES` (upstream issue #19120).
- **Shape:** the creation-side fix (pin the umask) plus recovery for installs that already have a
  broken link (report `stale` instead of throwing). 4 files.
- **Verified:** typecheck, `pnpm build`, full suite 81,234 pass, plain `oxlint`, changed-code gate;
  both review bots clean; CodeRabbit's two threads resolved. Manual before/after on installed builds
  (`0700` → `0755`).
- **Blocked on:** nothing — upstream closed it on 2026-10-16 with no review and no comment
  (`local/branch-status.mjs` reports `#20813 closed (upstream)`). The branch is still on the fork and
  the fix is not in any upstream release, so it can be re-opened or carried upstream on request.

### fix/copilot-background-work

- **Why:** Copilot panes reported `done` while background shells or subagents were still running, and
  a `Notification(permission_prompt)` was treated as `blocked` even though approval may be automatic.
- **Shape:** per-pane background-work state machine + the permission-prompt correction, in three
  files plus tests. 4 files, +394/−19.
- **Targets:** no issue of its own. It is the Copilot counterpart of #10997 / #12382 (Claude).
- **Verified:** typecheck, 1,138 tests, plain `oxlint`.

### nplez1/Copilot-Auto-Approval-Issue

- **Why:** follow-up to `fix/copilot-background-work`, verified against live Copilot CLI 1.0.87
  captures. Copilot panes still showed "Needs attention" for permission requests resolved without
  the user (auto-approval), and the background-work tracker matched signals Copilot never sends:
  shells were detected via invented `background`/`run_in_background` fields (never a real one), every
  `task` counted as background (so sync subagents leaked a count and pinned monitoring), a subagent's
  own background shell was dropped, and a subagent's session events were attributed to the lead pane.
- **Shape:** corrected to the real signals — `mode:"async"`/`detach:true` shells registered from the
  start's result and settled by a `shell_completed` notification or a `read_bash`/`stop_bash` result
  — plus per-shell identity matching, `mode:"background"`-only subagent counting, and child-session
  events keyed against the pane's lead session id. New `copilot-background-work-state.ts` and three
  test files (two split off the oversized normalization test, one replaying a real capture).
- **Targets:** upstream #19780 (auto-approved permission notifications) and #20810 (Copilot pane
  `done` while background work runs).
- **Verified:** `pnpm tc`, changed-code quality gate, targeted `oxlint`, 1,300 tests across
  `src/main/agent-hooks` + `src/shared/agent-hook-listener`, and a replay of a real nested Copilot
  capture.

### nplez1/bug-copilot-and-pi-questions-stay-working-instea

- **Why:** issue #145 — a Copilot pane holding a question or an approval dialog kept reading **Working**,
  so the agent never reached the dashboard's **Needs You** lane.
- **Shape:** Copilot's hook stream cannot prove a dialog — `permission_prompt` also fires for the requests
  its CLI approves itself (3,611 assisted to 831 asked across the 328 recorded sessions behind
  `89a758b98d`), which is why that lane is dropped, and `PermissionRequest` precedes both a prompt and
  a silent approval. The pane's screen already carries the evidence in the blocked-text layer the terminal waits read; it just
  never reached the status row. A stored `working` row now arms one deferred read per pane (250 ms, so the
  TUI can paint the dialog first). If the screen shows an approval or an interactive prompt gained during
  that row's turn, the row is repainted `waiting` with the pane's identity and tool line intact; while
  that wait stands it is re-read once a second (slowing to one per five) so the dialog leaving the screen
  ends it — nothing posts when a person answers, and `PostToolUse` comes only after the approved command
  finishes. The runtime's wait-blocked scan also reports the moment a dialog appears, so a dialog painted
  long after the agent's last hook is seen without a timer. Gated to `copilot` and to rows this host owns
  (`connectionId === null`), the way remote Claude evidence is already skipped. New `shared/agent-screen-prompt.ts`,
  `agent-hooks/server/server-screen-prompt-{corroboration,wiring}.ts`,
  `runtime/terminal/wait/terminal-pane-screen-prompt.ts`; reader bound in both bootstraps.
- **Pi is NOT fixed here, and the reason is measured.** A real PTY capture of Pi-Bolt 1.3.0's select
  dialog (`pi --no-extensions -e <select extension>`, 100x30) shows it painted with cursor addressing:
  the visible grid carries `↑↓ navigate  enter select  escape/ctrl+c cancel`, but the tail text
  `detectTerminalWaitBlockedReason` reads never contains it, so a Pi screen anchor cannot fire. A Pi fix
  needs the emulated screen plus its own "gained" stamp — a separate change, tracked on #145.
- **Targets:** fork issue #145. Upstream-worthy: the Copilot half is the negative of #19780, which taught
  Orca to stop trusting `permission_prompt` — nothing replaced that lane, so a real dialog going
  unanswered had no reporter.
- **Review:** `claude/opus` at high reasoning, five rounds, each over a corrected revision. Round 1:
  the repaint dropped `providerSession`/`launchToken` (the #10630 regression); the wait never ended,
  because the next hook after an approval is the completed command; a dialog was seen only inside the
  250 ms window; the Pi anchor was written without a capture — which the capture then disproved; no
  teardown for pending reads; `readPaneScreenPrompt` untested. Round 2: the new runtime dep was declared
  but never assigned, so the gained-dialog path was a no-op; a repaint of the dialog restarted the loop
  and lost the release; the Pi anchor was still committed; a one-minute cap re-introduced the stuck wait;
  a store refresh of our own row ended the loop; remote rows were not excluded. Round 3: the commit
  attributed the measured ratio to the wrong source and duplicated a paragraph; it claimed a full run
  that had not finished; the slow-re-read case could not fail; the release cancelled the read its own
  write scheduled; a restored wait row had no loop. Round 4: the base had moved under the branch; a
  hydrated wait row was never adopted (and its first test called `arm` directly, so it passed anyway);
  the release-order fix had no test; this entry overstated the history. Fixed, with a case for each that
  fails without the fix (the hydration case was verified by disabling the adoption call). Copilot panes
  over SSH are **not** covered — this host does not own those rows — and #145 stays open for Pi.

### fix/repo-catalog-connection-fence

- **Superseded on 2026-10-11 — do not open this.** Upstream landed `63b3f15cc4` (_every repo
  catalog uses the host-catalog fence_, #27116), its own fix for #20811: `claimHostCatalogFence` /
  `isHostCatalogFenceCurrent` removed both the fork's per-host generation map and its connection
  fence, and upstream's `failed` flag keeps repo-scoped UI from being validated for a host that
  never answered. The 2026-10-11 sync took upstream's side in full, so the branch has nothing left
  to contribute upstream. Its fix is already on `main` either way.
- **Why:** an all-hosts repo catalog fetch could outlive the connection it started on, letting a
  catalog fetched over the old connection overwrite the new one's. Also fixes repo-scoped UI being
  validated for a host that never answered.
- **Targets:** upstream issue #20811 (filed).
- **Verified:** typecheck, 4,519 tests, plain `oxlint`.

### fix/claude-codex-enterprise-accounts

- **Why:** enterprise and usage-billed plans report a spending ceiling instead of quota windows, so
  they read as "No usage data". This surfaces the ceiling percentage and the amounts against it.
- **Targets:** upstream issue #8664.
- **Verified:** typecheck, full suite, quality gate.

### feat/copilot-usage / feat/deepseek-usage / feat/fireworks-usage

- **Why:** three new usage providers for the status bar, each split from the original combined
  branch and self-contained (shared modules duplicated deliberately — these were built before the
  decomposition rules existed).
- **Targets:** #6892 (Copilot), #12869 (DeepSeek), #20812 (Fireworks, filed).
- **Verified:** typecheck + provider tests each; full suite for the enterprise branch.
- **Caveat:** `feat/copilot-usage` is 77 files and includes the inline-setup UI, so it needs
  before/after screenshots before it can be opened.

### feat/worktree-scan-cache-persistence

- **Why:** persist the worktree scan so a cold start can hydrate from it instead of re-scanning.
- **Shape:** main-process cache + preload surface. 12 files.
- **Verified:** typecheck, 666 tests across the touched surface, plain `oxlint`.
- **Note:** 2 test files here are the splitting agent's adaptations, not the author's.

### fix/terminal-session-reconnect

- **Parent:** `feat/worktree-scan-cache-persistence` (do not measure it against main — that would
  attribute the parent's files to it).
- **Why:** reconnect a session's terminals. Own delta is 3 files, +134/−53.
- **Verified:** typecheck, 3,222 tests.

### feat/startup-worktree-hydration

- **Parent:** `fix/terminal-session-reconnect`, which itself needs
  `feat/worktree-scan-cache-persistence`. Land in that order.
- **Why:** renderer half of the cached-worktree startup path — the five new `renderer/src/startup/*`
  modules, hydration keys, and the deferred activation/GitHub-refresh work.
- **Own delta:** 23 files, +654/−159.
- **Verified:** typecheck, 12,534 tests.
- **Note:** 3 test-harness files here are the splitting agent's adaptations.

### feat/startup-service-ordering

- **Why:** order first-window and PTY startup so services that others depend on come up first.
  12 files.
- **Verified:** typecheck, 1,431 tests, plain `oxlint`.

### fix/agent-status-routing-readiness

- **Why:** make agent-status IPC routing wait for readiness rather than dropping events that arrive
  before the renderer can accept them. 12 files, but only +33/−7 of production change.
- **Verified:** typecheck, 1,860 tests.
- **Note:** 7 files here are the splitting agent's harness adaptations.

### nplez1/issue-151 — the known-red allowlist (fork issue #151)

- **Why:** gate 1's allowlist had drifted into the shapes its own note warns against: 20 file-level
  wildcards that also mask a _new_ failure in the same file, eight entries stale, and two reds outside
  the file so the gate could not produce a verdict at all. Three of the entries also named files
  upstream's own unit lane excludes, which the gate was nonetheless running.
- **Shape:** `local/gate-unit.mjs` runs the unit lane's file set (`ORCA_BALANCE_UNIT_SHARDS=1` →
  `UNIT_EXCLUDE`, 80 files here), asserts the report collected none of them, refuses an allowlist entry
  for a quarantined file, and runs the fork-local `local/**/*.test.mjs` lane that nothing else reached.
  The manifest is 31 named entries whose arithmetic closes. Two reds the tightening surfaced were
  repaired rather than recorded (`pane-screen-prompt.spec.ts` asserted `null` where the implementation
  documents `undefined`; a privileged-CLI case linked an `orca` launcher the fork ships as `orca-np`),
  and `tests/tools/unit-gate.test.mjs` pins the judging rules and the manifest invariants.
- **Already done by earlier syncs:** § 2 (the eight stale entries were pruned at the 2026-10-21
  reconciliation) and § 4 (both formerly-unlisted reds pass). The re-diagnosis is in
  [LOCAL-PATCHES.md](./LOCAL-PATCHES.md) § `local(test)`: the extend test's mock named a path the
  2026-10-19 reorganisation deleted, so it was inert and the real module loaded; the `TypeError: {}
  is not iterable` rejections had a separate cause — the renderer reclaim bridge, fixed in
  `2368ed38da`. Both files are fork-owned, so nothing goes upstream.
- **Verified:** `pnpm tc` clean; `check:code-quality:changed` clean; the focused suites for every file
  it touches; the full gate PASS with no stale or unseen entry. Reviewed by Opus 5.5, high, over three
  rounds (R1: 4 SHOULD-FIX; delta R2: 1 SHOULD-FIX; narrow R3: 2 MINOR) plus a resolution round on the
  `main` merge — clean of BLOCKER/SHOULD-FIX. The verdict line for the shipped revision is in
  the PR body, since `local/open-pr.mjs` requires a cached PASS for the exact head.

### nplez1/Hide-hosts — PR #9, **merged** (2026-09-19)

- **Landed as** `cad3e4df59` on `main` (`72034293d5`, the tip this sync was rebased from).
  The branch itself is gone from both the fork and this checkout, so `node local/branch-status.mjs`
  reports it MISSING — that is expected, not drift.
- **Why:** a host Orca imports from `~/.ssh/config` could only be removed, and the next sync brought
  it back, so there was no durable way to say "not on this machine's Orca". Discovered hosts now get
  a reversible Hide; hosts the user added keep the trashcan and cannot be hidden.
- **Shape:** a `hidden` flag on the target row plus `ssh:setTargetHidden`, mirrored into the renderer
  store so the host pickers (add-repo, composer/new-workspace, task page, automations, skill install)
  filter on it. Settings splits into a collapsed "Hidden (n)" section; the status bar drops a hidden
  host unless it is connected or connecting. 34 production files, +614/−142, across 3 new modules.
- **Why not filter `listTargets`:** that call also feeds the label/connection mirror whose readers
  treat a missing entry as proof the host was removed, so a filtered list would have rendered a
  hidden host's live workspaces as orphans. Fork PRs of this shape should keep the flag on the row.
- **Verified:** typecheck, changed-code gate (0 findings), max-lines ratchet, localization extraction
  - catalog, rpc-params catalog; 34,326 tests across the touched suites (487 in the files this PR
    adds or changes).
- **Note:** the `$electron` skill `AGENTS.md` names for rendered-UI checks is not installed in this
  worktree, so the new section's layout has no live screenshot. PR body says so under Visual Proof.

### nplez1/jira-object-array-fields — issue #162

- **Why:** issue #162 — Orca submitted array-of-object Jira fields (Component/s, Affects/Fix
  Version/s) as bare string arrays, which Jira rejects, so the value could never be set from the edit
  form or from a transition screen that requires it.
- **Shape:** the general fix the issue offers first. A new host module reads the project's
  `components`/`versions` lists (the project itself read from Jira, not split off the key) and attaches
  them as `allowedValues` on those three system fields in createmeta, editmeta and transition metadata,
  which turns them into the existing multi-select that submits `{id}` per entry; without a list the
  field keeps its text box and submits `{name}`. The edit form now offers the three system fields
  (nothing else in the detail view writes them). No new IPC or RPC method, so mixed host/client versions
  stay compatible. 17 files, 2 new modules.
- **Targets:** fork issue #162 (`Fixes #162`). Not upstream-bound.
- **Verified:** `pnpm tc`, changed-code quality gate (0 findings), targeted `oxlint`, `src/main/jira` +
  `src/shared/jira` (585 tests) plus the renderer Jira suites (553), and the Jira IPC/RPC/CLI suites
  (129). `pnpm lint` stops at four repo-wide ratchets (`id-only-store-write`, `repo-host-read`,
  `workspace-record-read`, `host-list-render`) whose flagged files are all untouched by this branch and
  whose offending lines exist at the base commit: red on `main` already, not caused here.
  `JiraIssueWorkspace.transition-source.test.tsx` used to pin the bare-string payload and now pins the
  name reference. Two Opus review rounds (high): round 1 found one BLOCKER (the control gate keyed off
  `items: string`, which some sites do not report) and one SHOULD-FIX (project guessed from the issue
  key); both fixed, round 2 (delta) clean with no BLOCKER/SHOULD-FIX left.

### nplez1/gate-unit-verdict — issue #150

- **Why:** issue #150 — `local/gate-unit.mjs` is gate 1 of the fork PR process, and it could report a
  PASS it never earned. Of its five items, item 1 (linked-worktree cache directory) had already landed
  in #160, the dirty-verdict half of item 3 in #177, and the missing `closeSync` import with the
  judgement module and its tests in #178. What was still open: Vitest's exit status was returned and
  never read, the cache key said nothing about the toolchains the machine-bound test classes depend on,
  and the flake waiver consulted only the test file.
- **Shape:** 9 files — 5 code (1 new) and 2 tests, plus the two docs. `local/gate-unit.mjs` reads the
  exit status through the rule `check-unit-shard-verdict.mjs` already applies to a CI shard, records
  `gateInputs` and compares it on read, refuses to record a run that is dirty, selected, incomplete or
  stale relative to HEAD, and never reads the cache under `--allow-dirty`. `local/gate-verdict-cache.mjs`
  carries the record/reuse decisions and the inputs fingerprint, so `open-pr` refuses a verdict recorded
  against a different toolchain, and the summary line marks a forwarded selector as a subset run.
  `local/unit-gate-judgement.mjs` gains the two fail-closed rules. `local/gate-flake-coupling.mjs` (new,
  split out to stay under oxlint's 600-line budget) couples a test to itself, its sibling module, its one
  level of imports, and the harness `sharedHarnessPaths` derives from the config and the runner. Tests:
  `tests/tools/gate-unit.test.mjs` (new, 24 cases over the fail-closed, cache and coupling rules) and two
  cases in `tests/tools/open-pr.test.mjs` (the gate-inputs refusal, and that both readers fingerprint the
  same bytes).
- **Targets:** fork issue #150 (`Fixes #150`). Not upstream-bound — every file is `local/` or
  `tests/tools/`.
- **Verified:** see the PR body for the final numbers and the review rounds. The shared `orca-queue` lock
  was held by other worktrees' full unit gates for most of this branch's verification window, so the
  focused suites were run directly with `node config/scripts/run-vitest.mjs` (the same runner `pnpm test`
  uses) and `pnpm tc` ran through the lock.

### nplez1/bug-windows-tasks-view-has-no-jira-settings-butt — issue #189, PR #205

- **Why:** issue #189 reports "the Tasks view shows no Jira settings button" on Windows. The issue's
  own triage settled that this is not a Windows bug: the whole Jira cluster in the Tasks source bar,
  including `TaskPageJiraSettingsLink` — the only in-product route to Settings → Tasks → Jira board
  view — rendered only while the Jira task source was selected, while the board it configures is
  global. From GitHub, GitLab or Linear the entry vanished and nothing in the Tasks view said where
  the configuration went, which is exactly the reporter's description.
- **Shape:** `SourceBar.tsx` — the settings link renders from every source when
  `taskSource === 'jira' || (jiraConnected && jira is a visible source)`; the Jira _site selector_
  stays gated on the selected source because it filters that source's issue list; and both right-hand
  clusters (Linear scope controls, Jira cluster) now sit in one wrapper so the outer
  `justify-between` row keeps two children and the Linear band does not split into three columns. New
  `SourceBar.test.tsx`, 7 cases. Most of the file's diff is the reindentation the wrapper causes.
- **Scope:** the issue's own remaining acceptance criteria are untouched — which app the Windows
  machine runs ("Orca" vs "Orca NP"), and the "old Jira board surface" half of the report, which the
  triage traced to upstream-vs-fork identity or an unconfigured `defaultJiraBoard`, not to a render
  path. The PR says so and the issue stays open.
- **Targets:** fork issue #189 (`Refs #189`, not `Fixes`). Not upstream-bound.
- **Second commit (`029d7f1076`), the board half:** the reporter confirmed the machine runs Orca NP and
  that the board was selected there, and that the list showed no "Return to board" button — which
  renders whenever `defaultJiraBoard` is set, so the renderer held `null`. Two silent paths can produce
  that: the picker wrote through `updateSettings`, which only `console.error`s and whose store mirror
  lands after the host write; and a runtime answering `method_not_found` for the board RPC persisted
  `viewMode: 'list'` to the device, outliving the runtime that could not serve it. The picker now uses
  `updateSettingsOrThrow` with a visible failure, and the capability fallback is in memory, keyed by the
  host that reported it, with a persistent notice and a retry. Which of the two happened on that
  machine is still unproven; the check that settles it is whether Settings → Tasks still shows the board
  after a restart.
- **Verified:** 7 new tests plus the unchanged `jira/SettingsLink.test.tsx`, `pnpm tc:web`, the
  changed-code quality gate (0 findings), `oxfmt --check`. Gate 1 not required by diff scope (both
  paths are under `src/renderer/src/`). No rendered-UI pass: happy-dom cannot assert layout, so the
  wrapper is reviewed by reading the JSX. Opus review (high): R1 found two SHOULD-FIX (the gear would
  also have appeared for users who never connected Jira; three children in the `justify-between` row
  moved the Linear selector into the middle), both fixed in R2, delta clean.

### main

This fork's own line: upstream `main` plus all of the above plus fork-only patches, and the only
branch that carries the release tooling. See [LOCAL-PATCHES.md](./LOCAL-PATCHES.md) for the patch
series, `.github/workflows/fork-release.yml` for the release pipeline, and
[RELEASE-RUNBOOK.md](./RELEASE-RUNBOOK.md) for the certificate-day deployment steps.

## Open threads

- **PR #20813 was closed upstream, not merged.** Upstream closed it on 2026-10-16 with no review and
  no comment, so the macOS CLI symlink fix is not in any upstream release. The branch is intact on the
  fork; re-opening it, or carrying the fix some other way, is a decision rather than a next step.
- **Do not open the other PRs yet.** A first-time contributor filing eight PRs into a queue that is
  not being triaged risks all of them going stale. Land one, become a `CONTRIBUTOR`, then move. The
  PR-bound branches are _not_ current — see § Base drift for the measured distance — so whoever opens
  one rebases it first, parent-first for the three-deep chain.
- **The release line works end to end.** Apple Developer Program is approved; `v1.4.197-np.6` was the
  first build signed with a Developer ID, notarized and stapled (`spctl` reports
  _accepted, source=Notarized Developer ID_). What remains unproven is **self-update**: one release
  cannot demonstrate it, so publish a second trivial one and watch a machine move on its own.
- **Resolved since this file was written:** the identity question (shipped as **Orca NP** — its own
  bundle id, data directory, home directory and CLI; see LOCAL-PATCHES.md § local(identity)), version
  numbering (`<newest upstream release at or before the sync base>-np.<run number>`, derived by the
  workflow, so each release names the upstream version it is comparable to), and the dev-channel leak
  (one update stream; see LOCAL-PATCHES.md § local(updater)).
- **A full `pnpm test` needs its environment before it can be trusted.** Verified on 2026-09-21, four
  unrelated setup gaps look like regressions and are not: the browser viewport suites need
  `ORCA_BACKGROUND_LAUNCH=1`; the mobile bundle and render suites need `mobile`'s postinstall
  (`node scripts/build-*-engine.mjs`) and a Playwright browser for the installed revision; the relay
  unit suites need the `cloud/` workspace installed (`pg`); and a leftover
  `tests/e2e/.cross-version-checkouts` (1.3 GB, ~184k files) overflows the `found.push(...)` spread in
  the e2e walker with `Maximum call stack size exceeded`. With those in place the 2026-09-21 sync ran
  green; without them, expect ~96 false failures.

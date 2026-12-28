# Never steal focus

- Run tests and agent-launched apps with `ORCA_BACKGROUND_LAUNCH=1`. Never show, focus or activate windows on the user's desktop; use CDP screenshots of hidden renderers.

# Checks

CI runs everything on every push, and this machine is shared with other agents. Local checks only catch what you'd be embarrassed to push.

- **Your own scripts count too.** Fuzzers, simulators, benchmarks and before/after comparisons use at most 2 workers and the smallest sample that answers the question. Never one worker per core.
- `/tmp` is RAM on many Linux machines. Put checkouts, builds, installs and captures in `~/.cache/<task>`, and delete them when you finish.
- Run them under `timeout`, not detached (`nohup`, `setsid`), and stop every app, emulator, container and server you started before you finish.

- Run `pnpm check:changed` once, right before pushing. Never `--no-verify`. It queues behind other agents' runs, so give it time and don't wrap it in your own lock.
- While iterating, run only what you touched: `pnpm test <file> --maxWorkers=2`, `pnpm tc:node|tc:web|tc:cli`, `oxlint --threads=2`/`oxfmt --threads=2` on your files. Never run the full suite or tests for code you didn't change. That's CI's job ([details](.github/CONTRIBUTING.md#targeting-local-tests)).
- If a check fails, fix the cause before re-running. If it fails twice, stop and report.
- **Never run raw `tsc`** (`tsc`, `npx tsc`, `node_modules/.bin/tsc`, `pnpm exec tsc`). Use `pnpm tc:node|tc:web|tc:cli` (or `node config/scripts/typecheck/project-execution/run-typecheck-projects-in-parallel.mjs --project=...` when avoiding `pnpm`), which runs incremental `bun check`.
- **Never run raw `vitest`** (`npx vitest`, `node_modules/.bin/vitest`, `node node_modules/vitest/vitest.mjs`, `pnpm exec vitest`): it skips the shared transform cache and costs twice the CPU, so the config refuses it. Use `pnpm test <file>` (or `node config/scripts/test-runtime/execution-policy/run-vitest.mjs run --config config/vitest.config.ts <file>` when avoiding `pnpm`), which uses the pinned Bun and the transform cache.

# Architecture

[`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md) maps the processes, what each owns, and where new code goes.

# Repo Rules

- **Do not add tests by default, including for bug fixes.** Prove the change by running it (app via CDP screenshot, CLI, script).
  - Write one only if you can name the data loss, security hole, race, wire/parser break or cross-platform path bug it catches. Can't name it? Don't write it.
  - Add a case to the existing test that owns the behavior before creating a file. Call real code with minimal mocks, hardcode expectations, and make sure it fails if the fix is reverted.
  - Never create a `.test.tsx`. Never test UI, wiring/IPC glue, mock calls, copy, constants or timing. Critical user flows go in `tests/e2e/golden-journeys`.
  - Delete low-value tests you touch instead of updating them. Read the [checklist](./docs/agents-md-refs/test-antipatterns.md) before adding any test; [perf contracts](./docs/agents-md-refs/test-antipatterns.md#perf-contracts) go only in `*.performance.test.*`.

# Renderer store

Use `useAppStoreKey`, `useAppStoreEntry` or `useAppStoreFields` from `@/store/use-app-store-keys` for reactive reads and `appStoreActions` for commands. See [store guidance](src/renderer/src/store/AGENTS.md) when editing a store reader or writer, including in components.

# Design System

All UI work — layout, color, typography, spacing, component selection, UX behavior — must follow [`docs/STYLEGUIDE.md`](./docs/STYLEGUIDE.md). Use the tokens defined in `src/renderer/src/assets/main.css` (the canonical source) and the shadcn primitives in `src/renderer/src/components/ui/`. Don't invent new color values, font sizes, or shadow tiers when a documented one already covers the role.

# Electron UI Validation

- Always run tests and agent-launched apps in the background with `ORCA_BACKGROUND_LAUNCH=1`.
- Never steal monitor focus or reveal test windows: no `show()`, `showInactive()`, `bringToFront()`, `app.focus()`, or OS activation. Use CDP screenshots of hidden renderers.
- Keep native-focus and visible-window tests paused on the user's desktop; run them on an isolated display or CI.
- Rebuild modified launch-policy code before running an app (stale build wrappers are not safe).
- Use the `$electron` skill and Playwright CDP for rendered Orca UI checks. Do not use computer-use for Orca UI validation.
- Rendered UI E2E checks need an explicit, reproducible viewport and state.
- Screenshot presentational components without Electron: `pnpm fixtures:shot <id>` ([fixtures](docs/agents-md-refs/component-fixtures.md)).
- Screenshots/GIFs: dev build with seeded data, fixtures or mockups only; never real data.

# Code Style

## Avoid Comments

- Only use when code does not describe
- BE CONCISE. 1 LINE if possible (why not how)

# First Class Citizens

Every change must consider these areas:

1. Cross-Platform Support (mac/linux/windows)
   - Guard platform-specific behavior at runtime; use platform-aware shortcuts, paths, and existing process wrappers. Before changing platform-specific code, processes, shells, shortcuts, paths, or native modules, read [`docs/agents-md-refs/cross-platform-support.md`](./docs/agents-md-refs/cross-platform-support.md).
2. Remote hosts
   - Features should work locally and on remote hosts
3. Mobile
4. Folder Workspaces
   - Don't assume every workspace is a git worktree.

# Footguns

## Git / GitHub

If changing code around `git`, `gh`, source-control, or review behavior read [`docs/agents-md-refs/git-workflow.md`](./docs/agents-md-refs/git-workflow.md).

## File Path Search

The Explore pane's filename filter and Quick Open both search a workspace's file paths, and both are bounded. Before changing how either pane filters, or any bound that applies to a file listing, read [`docs/reference/file-path-filtering-at-scale.md`](./docs/reference/file-path-filtering-at-scale.md): the search must scan and count everything while the display keeps a bounded page, and a filter may claim "no files match" only when the host scanned the whole workspace. `QUICK_OPEN_LISTING_MAX_RESULTS` is an OOM bound — do not raise or remove it to make a filter find more.

# Fork workflow (`nplez1/orca`) — local, not proposed upstream

Everything above is upstream's guidance and stays authoritative. This section is fork-local: it
describes how work reaches a branch and a PR in this fork. See [`LOCAL-PATCHES.md`](./LOCAL-PATCHES.md)
for why fork-only material lives outside PR-owned files.

## Remotes — work goes to the fork

- `origin` → `ssh://git@ssh.github.com:443/nplez1/orca.git` — **the fork. This is where work goes.**
- `upstream` → `https://github.com/stablyai/orca.git` — someone else's repository. **Read-only.**
- Worktree branch: `nplez1/<Task>`.

**Never open a PR or an issue on `stablyai/orca` unless upstream is asked for in so many words.** If
one was already opened, say so before anything else and offer to close it.

## Opening a PR — use the script, never hand-rolled `gh`

```bash
body=$(mktemp "${TMPDIR:-/tmp}/orca-pr-body.XXXXXX")   # unique per agent — /tmp is shared
node local/open-pr.mjs --title "<conventional title>" --body-file "$body"
node local/open-pr.mjs --title "..." --body-file "$body" --dry-run         # inspect first
node local/open-pr.mjs --title "..." --body-file "$body" --upstream        # only when asked
```

The body path is `mktemp`-derived on purpose: several agents run at once on one machine and share
`/tmp`, and a fixed `/tmp/body.md` has already collided between two of them.

It defaults to fork `nplez1/orca` / base `main`, requires `--upstream` to leave the fork, and
refuses a head that does not descend from its base. The base is resolved against the remote the PR
targets (`upstream` for an upstream PR, `origin` otherwise), because the two track different branches,
and an upstream head carrying any `local(` commit — or any fork-owned path (`local/`,
`LOCAL-PATCHES.md`, `BRANCHES.md`, `UPSTREAM-SYNC-RUNBOOK.md`, `.husky/commit-msg`) — is refused
outright.

**Both PR gates are read by that script.** It refuses any PR whose body has no review claim line. The
reviewer, the reasoning level and the shape of that line all come from `REVIEWER` and
`REVIEW_CLAIM_EXAMPLE` in `local/pr-body-claims.mjs` — the script prints the example it wants when it
refuses a body, so there is no copy of it here to go stale.

Gate 1 is **diff-scope dependent**, because the full unit suite moved off the PR boundary and onto the
nightly `fork-main-tests.yml` lane plus the release gate (`~/Code/orca/AGENTS.md` § Verification tiers —
the cross-worktree file; this repo's `AGENTS.md` has no such section). The script
requires a cached unit-gate PASS for this exact revision (`orca-queue node local/gate-unit.mjs` writes
one per revision) only when a changed path is a **global input** — `package.json`, the lockfiles,
`config/**`, a root `tsconfig*.json`, `src/packages/**`, `src/shared/**`, a file a unit setup file
imports transitively (it loads in every test worker, so it is global whatever its path says), or
anything outside the source, test, doc, fork-tooling and workflow trees. An ordinary `src/` change is
verified by its targeted tests, and the script prints `gate 1 not required` instead of demanding a
suite run. Measured
on the last 40 commits, 15 touched `src/shared` or `src/packages`, so roughly a third of changes still
carry the full gate — the third with the blast radius.

Gate 3 is **lint**: the script requires the PASS marker a full, clean `orca-queue node local/gate-lint.mjs`
writes for the head itself — not an ancestor, because lint reads Markdown (`check:readme-local-links`,
`verify:bundled-skill-guides`), so a docs-only commit can still turn it red. An upstream PR is
exempt, because upstream's CI lints it. Measured 2026-11-13 →
11-27, 37 of 118 `Fork PR gates` runs went red, every one of them at the lint verdict, while the PR
opener never asked. Iterate with `node local/gate-lint.mjs --fast` — 16 steps in about 45 s, no queue,
no marker — which every one of those 37 runs would have failed locally; then run the full gate once on
the committed head.

`--waive-gate <1|2|3>:<reason>` records a deliberate exception and writes `Gate <n> waived: <reason>`
into the PR body, because a waiver a reader cannot find is not recorded. Gate 1 is fork-local either
way, so an upstream PR carries no verdict for it and always needs an explicit
`--waive-gate 1:"upstream PR, gated by upstream CI"`. `--dry-run` reports a refusal instead of
aborting, so the decision can be inspected before the ~20-minute run.

Why the ancestry check matters: `main` names a different line on each remote. A head cut from
`upstream/main` and opened against the fork's `main` looks like a small diff locally but carries every
fork-only patch as a reversion — that is where the ~300k-line PRs came from.

## One owner per PR

The rule is **one owner per pull request**: a PR has exactly one owner — whatever opened it, the
driver or a person — and it keeps that owner until it is merged or closed. Nobody else pushes to its
branch, force-pushes it, rebases it, or answers a reviewer in the owner's place. If you did not open
it you may read it, review it, and comment on it; the change itself goes through its owner. Acting at
the owner's explicit request is the owner acting; ownership changes only by an explicit handoff.
Reviewers review, owners change. When two things both "help", the head moves under the reviewer and
every round is against a different commit — that is what #520 cost.

This is a written rule, not an automated check: nothing stops a second agent or person from pushing
to someone else's PR branch.

## Branch state

- `node local/branch-status.mjs` — live SHAs and PR state. **Source of truth.** The inventory is derived
  from `refs/heads/nplez1`, `origin/nplez1/*`, `main` and the fork's own heads, and PR state is read
  from both `nplez1/orca` and `stablyai/orca`; `--local-only` skips the network. A dependency key that
  matches no branch is reported rather than ignored.
- [`BRANCHES.md`](./BRANCHES.md) — why each branch exists, what blocks it, dependency order. Read before
  any PR or branch work. It records what the script cannot know; if the two disagree, the script is right.
- [`LOCAL-PATCHES.md`](./LOCAL-PATCHES.md) — the fork-only patch series.
- A `local(...)` commit is refused on any branch that does **not** descend from `main`
  (`.husky/commit-msg`). The test is ancestry, not the branch name: every fork PR branch carries
  `main` in its history and is allowed, `main` itself is allowed, and an upstream-bound branch cut from
  `upstream/main` is refused. If it fires, switch branches — do not bypass it.
- Fork PR branches are cut from `main`; upstream-bound branches from `upstream/main`.
- Chained branches rebase **parent-first**. Force-push with `--force-with-lease origin <branch>`.

## Verify

- Typecheck `pnpm tc` (`tc:node` / `tc:cli` / `tc:web`) · tests `pnpm test <path>`
- Changed-lines gate: `pnpm run check:code-quality:changed` — the fork's `pr.yml` runs it as step
  `changed-code-quality`, but that workflow is `disabled_manually` here, so on this fork it runs only
  when an agent runs it
- Lint `pnpm exec oxlint` · format `pnpm format`
- **Always pass an explicit `timeout`** for typecheck, test, or lint: the harness default is below
  their real cost and causes repeated timeouts and restarts. The unit is per-harness — pi's Bash tool
  takes **seconds** (`timeout: 600`), Claude Code's takes **milliseconds** (`600000`). An ms-scale
  number handed to pi is not rejected, it just means ~7 days: no deadline at all.
- **A turn may not end with only a detached background process outstanding**: pi does not notify on a
  bash job, so nothing ever wakes that turn. Hold the turn with a sized foreground command, or hand the
  work to an Agent, which does notify.
- Electron and tests: `ORCA_BACKGROUND_LAUNCH=1`, hidden renderers, CDP screenshots. Never steal focus.

## CI-fix cycle — standing preference

When asked to fix CI failures:

1. `gh pr checks` to identify the failing checks.
2. Run **only the failing test files** locally.
3. Commit and push.
4. **Let CI verify — do not run the full suite locally.**

Do not poll CI with long sleeps inside one turn; one check after the push, then report. A full
relevant-suite run is still expected **before opening a PR** — this preference is about CI-fix cycles,
not about skipping verification on new work.

## Dev build identity

This fork ships as **Orca NP** — its own bundle id, data directory, home directory, and CLI name (see
[`LOCAL-PATCHES.md`](./LOCAL-PATCHES.md) § `local(identity)`). Launch and point at **Orca NP**, never
the upstream `Orca` app. If a path or launcher looks like upstream's, stop and check.

## Host settings replication

One machine is authoritative for settings and provider credentials and replicates them to its
subordinate paired hosts. The design, the field-disposition contract, and the open questions are in
[`docs/reference/host-settings-replication.md`](./docs/reference/host-settings-replication.md) —
read it before changing how a host resolves a setting, a provider credential, or the fork's own home
directory.

## Project skills

This repo's agent skills are tracked by the `local(skills)` patch at
`.agents/skills/{electron,typescript,react-useeffect}`. A worktree branched before that patch has none
— that is expected, not a missing install. Do not look for them in `~/.agents/skills/`.

For rendered Orca UI validation use the `$electron` skill plus Playwright CDP — not computer-use.

## Shared / multi-agent worktrees

When other agents may be editing the same worktree: re-read a file **in the same turn** as your edit
(never from a body read several turns earlier), keep edits small and disjoint, make each `oldText`
unique in the file, and re-check the file afterwards. Never emit overlapping edits in one call.

## Delegation defaults

When handed a bounded research, review, or implementation prompt, assume unless it says otherwise:

- **Read-only** unless the prompt says to write.
- **Worktree-scoped**: read, search, and edit only under the worktree path named. Never read outside it.
- **Cite `file:line`** for every claim about existing code.
- **Respect any word budget** given.
- **Report what was not verified**, plus any cap, skip, or sampling applied.

## Search; do not guess paths

- Resolve a path with a search before reading it. On `ENOENT`, search for the real path — do not guess
  a second spelling.
- Filename search: `fd`. Content search: `rg`. (`bfs` is not installed by default.)
- Never edit a path that has not been confirmed to exist.

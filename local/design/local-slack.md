# Self-Hosted Slack Bot Integration (No Orca Account)

**Status:** Planned (2026-12-01) — ready for implementation across Phases 1–3.
**Scope:** Fork-only (`local(slack)`), never proposed upstream. Keeps Orca Cloud Slack intact as an option ("Orca hosted") while adding a 100% local ("Self hosted") Slack Socket Mode + direct Web API path with zero Orca account requirement and zero data sent to Orca's servers.

---

## Goal Description

Today, connecting an Orca bot to Slack requires signing into an Orca Cloud account (`<OrcaCloudSignInGate>` in `src/renderer/src/components/bots/slack/BotSlackSetupDialog.tsx`) and routing all Slack traffic through Orca's cloud relay (`connector.orca.dev`). While Orca Cloud already creates a per-bot Slack app, Orca's servers hold the Slack tokens, terminate Events API webhooks, and proxy every message, thread read, reply, and file attachment. That makes the built-in Slack connector unusable in corporate environments where project code and internal Slack messages cannot leave the company boundary to third-party servers.

This plan designs a **100% local ("Self hosted") Slack integration** that requires **no Orca account**, sends **zero data to Orca's servers**, and **mirrors the Google connector's polished in-chat bot-card setup experience** (`GoogleHostChoiceDialog`, host-persisted setup runs, live in-chat cards with locked receipts, `do-it-for-me` / `guide-here` / `guide-browser` modes, secret-safe credential capture, proactive offer cards, and encrypted per-host storage).

### How It Works at a High Level

- **Transport**: Uses **Slack Socket Mode** (`settings.socket_mode_enabled: true`). The bot's Orca host (desktop app, `orca serve`, or `orcad`) opens an outbound TLS WebSocket directly to Slack via `POST https://slack.com/api/apps.connections.open` (App-Level Token `xapp-...`) and calls Slack's Web API directly (`https://slack.com/api/*`) using the Bot User OAuth Token (`xoxb-...`). No public HTTP endpoint, tunnel, or Orca relay is required.
- **Google-Style In-Chat Bot-Card Onboarding**:
  - Clicking **Connect Slack** opens `SlackHostChoiceDialog` (**"Self hosted"** vs. **"Orca hosted"**, plus a footer **"I already have a Slack app"** shortcut — mirroring `GoogleHostChoiceDialog`).
  - Choosing **Self hosted** starts a **host-persisted setup run** inside the bot's own chat (`LocalSlackSetupRuns`, persisted to `<userDataDir>/orca-local-slack-setup-runs.json`), driving live in-chat cards (`path` -> `scopes` -> `progress` -> `step` -> `connect` -> `connected`) with locked `✓` receipts, hidden `'card-answer'` bot wakeups, copy-numbering when re-posted lower in chat, embedded-browser assistance (`do-it-for-me` / `guide-here` / `guide-browser`), browser page-text withholding on Slack token pages, and seamless pause/resume across restarts or multi-day corporate Slack admin-approval queues.
  - Reusable fork-owned card primitives (`BotSetupCardPrimitives.tsx`, built on `NativeChatCardFrame`) establish a shared visual & architectural template that **Photon** (`local/design/imessage-channel.md`) and **Webhooks** (`local/design/local-webhooks.md`) can adopt next to bring their setup flows inline with Google and self-hosted Slack.
- **Credential Storage**: Tokens (`xoxb-...`, `xapp-...`) and app metadata are encrypted locally per host under `~/.orca/slack/` (using the fork's `HOME_DIRECTORY_NAME`, identical to Google's store) via `src/main/credentials/integration-credential-file.ts` (`safeStorage` / OS keyring + `0o600` fallback). Credentials never sync to Orca Cloud or across hosts.
- **Phased Parity**:
  - **Phase 1**: Core conversational bot (Host choice, full in-chat setup-run engine & bot cards, `orca bot slack-setup` CLI, browser token-page withholding, encrypted store, Socket Mode inbound/outbound, `ExternalConversationSeam` integration, replies, attachments, reactions, interactive prompts & `--choice` buttons, live status activity, leave-thread/mute, local "Who can ask" enforcement, proactive offer card, Settings UI, remote/paired host support).
  - **Phase 2**: Local `orca slack` CLI tools (`find`, `check`, `read`, `post`, `react`, `edit`, `delete`, `attach`, `pin`, `canvas`, `list`, `scheduled`) executing directly against Slack's Web API.
  - **Phase 3**: Local Slack Mirror (`chat:write.customize` person/computer post-as + mirror held-turn sequencing) and local Slack Automation Triggers evaluated directly from the Socket Mode event stream.

---

## Key Architectural Invariants & Decisions

> [!IMPORTANT]
> **Zero-Cloud-Leakage Invariant**: Even if the user is signed into an Orca Cloud account for another connector (e.g., personal GitHub, Linear, or a separate Orca-hosted Slack bot), a self-hosted Slack link (`mode: 'local'`) must **never** transmit its `teamId`, `appId`, member list, channel names, messages, turn outputs, files, or triggers to `connector.orca.dev`. Every cloud egress point (`hostNeedsConnector`, `connectorBots`, `connectorTriggers`, `connector-turn-events`, `bot-avatar-sync`) must explicitly exclude local Slack links and conversations.

> [!IMPORTANT]
> **Bot-Secret Isolation During In-Chat Setup**: Mirroring Google's `src/main/google/google-setup-key-download.ts` security boundary:
>
> 1. When running `do-it-for-me` or `guide-here` in Orca's embedded browser, Orca **withholds page text** on Slack's OAuth token and App-Level Token pages (`https://api.slack.com/apps/*/oauth*`, `/general*`) so `xoxb-` and `xapp-` secrets never leak into the bot's context window.
> 2. The `connect` in-chat card submits tokens directly via owner-only RPC (`bots.localSlack.verifyTokens` / `bots.localSlack.connect`) — **never** as chat text — and only sends a secret-free hidden `'card-answer'` (`Card local-slack-setup/connect answered: connected team=<name>`) to wake the bot.
> 3. Strict actor rules (`local-slack-setup-rules.ts`) prevent bots from starting in `do-it-for-me`, taking clicks back (`take-over`), finishing `connect` or person-owned steps, or invoking owner recovery actions.

> [!IMPORTANT]
> **App-to-Bot Mapping (1:1 Default with Decoupled Credential Store)**:
>
> - **Phase 1 Default**: **1 Slack app per bot (per workspace)** — matching Orca Cloud's exact model so each bot has its own `@BotName`, dedicated DM, and avatar in Slack, and reuses `bot.slackApps` seamlessly.
> - **Decoupled Storage for Future Shared-App Support**: Because credentials live in a host-level registry (`~/.orca/slack/apps/<appId>.enc`) separate from `bot.slackApps`, a future enhancement can allow multiple Orca bots to bind to one corporate-approved Slack app (routing via channel-to-bot binding or `@SharedApp <bot-name>` prefix + `chat:write.customize` display name) without migrating credential storage.

> [!WARNING]
> **Slack Platform Limitation — App Icon Upload**: Slack's Web API does not expose a public endpoint to upload a Slack app's profile icon image (`apps.manifest.update` only updates metadata/scopes/events). The in-chat `connected` card (and Settings) will provide a 1-click **"Save bot icon PNG"** button + direct link to `https://api.slack.com/apps/<appId>/general` so the user can drop the mascot icon into Slack in seconds. (In Phase 3, `chat:write.customize` handles custom sender icons on mirrored messages.)

> [!NOTE]
> **Fork Maintainability (`LOCAL-PATCHES.md` Compliance)**: All new implementation logic lives in **fork-owned directories** (`src/shared/slack-local/`, `src/main/slack-local/`, `src/cli/bots/bot-local-slack-setup.ts`, `src/renderer/src/components/bots/setup-cards/`, `src/renderer/src/components/bots/slack-local/`). Touches to upstream-owned files are minimal seam hooks with **zero explanatory comments** in upstream files so future upstream syncs remain clean.

---

## Architecture Overview

### System Topology

```mermaid
flowchart LR
  subgraph UserHost["User's Orca Host (Desktop / orca serve / orcad)"]
    UI["Renderer UI\nSlackHostChoiceDialog\nLocalSlackSetupChatCard (in-chat)\nBotSlackCard / LocalSlackAppsSettings"]
    Setup["LocalSlackSetupRuns\n+ Chat Card Writer\n+ Browser Secret Guard"]
    RPC["Runtime RPC\nbots.localSlack.* / bots.localSlackSetup.*\nbots.slack.* (merged)\nconnector.{reply,act,react,leaveThread}"]
    Creds["LocalSlackCredentialStore\n~/.orca/slack/apps/<appId>.enc\n(safeStorage / 0o600)"]
    Svc["LocalSlackService\n(Socket + Web + Inbound + Outbound\n+ Actions + Mirror + Triggers)"]
    Seam["ExternalConversationSeam\n(multi-watcher ConversationEvents)"]
    Bot["Bot Native Chat & Agents"]
    Cloud["ConnectorCloud\n(optional, bypassed for local Slack)"]

    UI <--> RPC
    RPC <--> Setup
    Setup --> Bot
    RPC <--> Svc
    Svc <--> Creds
    Svc <--> Seam
    Seam <--> Bot
    Cloud -. "filters out local Slack" .- Seam
  end

  subgraph Slack["Slack Servers (Company Workspace)"]
    WS["Slack Socket Mode\nwss://wss-primary.slack.com\n(apps.connections.open)"]
    API["Slack Web API\nhttps://slack.com/api/*"]
  end

  subgraph OrcaCloud["Orca Cloud (connector.orca.dev)"]
    Relay["Cloud Relay\n(ZERO traffic for self-hosted Slack)"]
  end

  Svc <== "Outbound TLS WebSocket\n(xapp-...)" ==> WS
  Svc <== "Direct HTTPS\n(xoxb-...)" ==> API
  Cloud -. "Only if user uses\nOrca-hosted connectors" .-> Relay
```

### In-Chat Bot-Card Setup Flow (Mirroring Google)

```mermaid
sequenceDiagram
  actor User
  participant UI as Bot Chat (In-Chat Cards)
  participant Host as Host (LocalSlackSetupRuns)
  participant Bot as Bot Agent (orca bot slack-setup)
  participant SlackAPI as Slack API (slack.com/api)

  User->>UI: Click "Connect Slack" (or bot posts Connector Offer card)
  UI->>User: SlackHostChoiceDialog ("Self hosted" vs "Orca hosted" + "Already have an app")
  User->>UI: Pick "Self hosted" -> Continue
  UI->>Host: bots.localSlackSetup.start({ botId, from: 'add-connector' })
  Host->>UI: Write in-chat `path` card (How should we set it up?)
  Host->>Bot: Hidden wake turn ("Local Slack setup started...")

  alt User picks do-it-for-me / guide-here / guide-browser
    User->>UI: Click mode on `path` card
    Host->>UI: Lock `path` card with receipt; write `scopes` card
    User->>UI: Confirm capability checkboxes on `scopes` card
    Host->>UI: Lock `scopes` card with receipt; write live `progress` card
    Host->>Bot: Hidden card-answer wake ("Card local-slack-setup/scopes answered: ...")
    loop Steps: create-app -> install-app -> socket-mode
      Bot->>Host: `orca bot slack-setup step|need-user`
      Host->>UI: Update `progress` card; write `step` card when user's turn
      Note over Host,Bot: Embedded browser withholds page text on /oauth & /general token pages
      opt Corporate admin approval required on install-app
        User->>UI: Click "Waiting for admin approval" on `step` card
        Host->>UI: Mark run paused (`awaiting-approval`); survives restarts!
      end
      User->>UI: Click "Done" (or "Take over from here") on `step` card
    end
  else User clicks "I already have a Slack app"
    Host->>UI: Skip create/install/socket-mode -> jump straight to `connect` card
  end

  Host->>UI: Write owner-only `connect` card (never visible to bot)
  User->>UI: Paste xoxb- & xapp- (auto-detected from clipboard on focus)
  UI->>Host: bots.localSlack.verifyTokens({ botToken, appToken })
  Host->>SlackAPI: POST auth.test (reads x-oauth-scopes) + POST apps.connections.open + GET users.list
  Host-->>UI: { teamName, botDisplayName, grantedScopes, users }
  User->>UI: Confirm "Who are you in Slack?" -> Click Connect
  UI->>Host: bots.localSlack.connect({ botId, botToken, appToken, ownerUserId })
  Host->>Host: Encrypt to ~/.orca/slack/apps/<appId>.enc + start Socket Mode + update bot.slackApps
  Host->>UI: Lock `connect` card with receipt; write `connected` summary card
  Host->>Bot: Hidden secret-free card-answer ("Card local-slack-setup/connect answered: connected")
```

### Message Lifecycle (Inbound & Outbound)

```mermaid
sequenceDiagram
  participant Slack as Slack Socket Mode / Web API
  participant Sock as LocalSlackSocketClient
  participant In as LocalSlackInbound
  participant Seam as ExternalConversationSeam
  participant Out as LocalSlackOutbound

  Slack->>Sock: Envelope { envelope_id, type: "events_api", payload }
  Sock->>Slack: Immediate ACK { envelope_id } (< 3s deadline)
  Sock->>In: Dispatch deduplicated event
  In->>In: Drop self-messages (botUserId / bot_id)
  In->>In: Enforce local "Who can ask" (ownerUserId + bot.members)
  alt Unauthorized outsider
    In->>Slack: chat.postEphemeral (or DM refusal)
  else Authorized owner or member
    In->>Seam: start() or send() with ConversationKey(slack, team:ch:ts:bot)
    Seam->>Out: event: turn-started
    Out->>Slack: Post working status (+ Stop button)
    Seam->>Out: event: activity (throttled >= 3s)
    Out->>Slack: chat.update working status
    opt Explicit bot reply / react / prompt
      Out->>Slack: chat.postMessage / reactions.add / Block Kit prompt
    end
    Seam->>Out: event: turn-ended (final answer)
    Out->>Slack: Post chunked mrkdwn reply (local paths scrubbed) & clear working status
  end
```

---

## Proposed Changes

### Component 1: Shared Contracts, Data Model, Setup-Run State & Manifest Builder

#### [MODIFY] `src/shared/bots/bot-record-schemas.ts`

Extend `BotSlackAppSchema` with an optional transport mode (absent = `'cloud'` for full backward compatibility with existing bots, older builds, and mobile):

```ts
export const BOT_SLACK_MODES = ['cloud', 'local'] as const
export type BotSlackMode = (typeof BOT_SLACK_MODES)[number]

export const BotSlackAppSchema = lazyZodSchema(() =>
  z.object({
    appId: z.string().min(1),
    teamId: z.string().min(1),
    mode: z.enum(BOT_SLACK_MODES).optional().catch(undefined)
  })
)
```

#### [MODIFY] `src/shared/bot-types.ts`

Add pure helpers and narrow `botHasConnector` so local-only Slack bots do **not** trigger Orca Cloud connections or sign-in notices:

```ts
export function isLocalSlackApp(app: Pick<BotSlackLink, 'mode'>): boolean {
  return app.mode === 'local'
}

export function botCloudSlackApps(bot: Pick<Bot, 'slack' | 'slackApps'>): BotSlackLink[] {
  return botSlackApps(bot).filter((app) => !isLocalSlackApp(app))
}

export function botLocalSlackApps(bot: Pick<Bot, 'slack' | 'slackApps'>): BotSlackLink[] {
  return botSlackApps(bot).filter(isLocalSlackApp)
}

export function botHasConnector(
  bot: Pick<Bot, 'slack' | 'slackApps' | 'linear' | 'linearWorkspaces' | 'github'>
): boolean {
  return (
    botCloudSlackApps(bot).length > 0 || botLinearWorkspaces(bot).length > 0 || bot.github !== null
  )
}
```

#### [MODIFY] `src/shared/connectors/external-conversation-link.ts`

Add an optional field to `ExternalConversationLink`:

```ts
transport?: 'cloud' | 'local'
```

- `LocalSlackInbound` stamps `transport: 'local'` on every conversation link it creates.
- `ConnectorCloud` treats `link.transport === 'local'` as strictly off-limits even if `bot.slackApps` changes later.

#### [MODIFY] `src/shared/secure-storage/integration-credential-errors.ts`

Add `'Slack'` to `IntegrationCredentialService` and `isIntegrationCredentialDecryptionError(...)` so encrypted Slack token files reuse `src/main/credentials/integration-credential-file.ts`.

#### [MODIFY] `src/shared/connector-bot-slack-contract.ts`

Add optional `mode?: 'cloud' | 'local'`, `connectionStatus?: 'connected' | 'connecting' | 'reconnecting' | 'auth_error' | 'stopped'`, `grantedScopes?: string[]`, and `awaitingApproval?: boolean` fields to `ConnectorBotSlackState` so `BotSlackCard` and `useBotSlack` render both cloud and local workspaces cleanly.

#### [NEW] `src/shared/slack-local/local-slack-types.ts`

Defines shared types, token classifiers, and capability constants:

- `LOCAL_SLACK_CAPABILITY = 'slack.local.v1'` (host capability, mirroring `google.connect.v1`) and `LOCAL_SLACK_SETUP_CARDS_CAPABILITY = 'slack.localSetupCards.v1'` (client capability, mirroring `google.setupCards.v1`).
- Token classifier `classifyLocalSlackToken(raw: string): 'bot' | 'app' | 'config_refresh' | 'config_access' | 'user' | 'unknown'` (`xoxb-` = bot, `xapp-` = app; rejects `xoxp-` and `xoxe-` with specific inline guidance).
- `LocalSlackScopeTier = 'core' | 'cli_tools' | 'mirror_customize'`
- `LocalSlackConnectionStatus = 'connected' | 'connecting' | 'reconnecting' | 'auth_error' | 'stopped'`
- `LocalSlackAppSummary` (non-secret projection for UI/CLI): `{ appId, teamId, teamName, botUserId, botId, botDisplayName, ownerUserId, ownerName, grantedScopes, connectionStatus, lastError?, connectedAt, boundBotIds: string[], postAs: 'person' | 'computer' }`
- `LocalSlackVerifyResult`: `{ ok: true, appId, teamId, teamName, botUserId, botDisplayName, grantedScopes, missingCoreScopes, socketModeOk, users: Array<{ id, name, displayName, email?, avatarUrl? }> } | { ok: false, error, field?: 'botToken' | 'appToken' | 'socketMode' | 'scopes', detail? }`

#### [NEW] `src/shared/slack-local/local-slack-manifest.ts`

Generates a valid, minimal-by-default Slack App Manifest JSON/YAML and pre-filled creation URL:

- **Core Chat tier (always included)**:
  - `bot` scopes: `app_mentions:read`, `chat:write`, `im:history`, `im:read`, `im:write`, `channels:history`, `channels:read`, `groups:history`, `groups:read`, `mpim:history`, `mpim:read`, `reactions:read`, `reactions:write`, `users:read`, `files:read`, `files:write`
  - `bot_events`: `app_mention`, `message.im`, `message.channels`, `message.groups`, `message.mpim`
  - `settings`: `{ socket_mode_enabled: true, interactivity: { is_enabled: true }, org_deploy_enabled: false, token_rotation_enabled: false }`
  - `features`: `{ app_home: { messages_tab_enabled: true, messages_tab_read_only_enabled: false }, bot_user: { display_name: sanitizedBotName, always_online: true } }`
- **Optional Scope Tiers (selectable on the `scopes` in-chat card)**:
  - `cli_tools` (Phase 2 extras): `channels:join`, `pins:read`, `pins:write`, `canvases:write`, `canvases:read`, `lists:write`, `lists:read`, `users:read.email`
  - `mirror_customize` (Phase 3 Slack Mirror): `chat:write.customize`
- **URL Builder & Deep Links**:
  - `buildSlackManifestCreateUrl(manifest)`: `https://api.slack.com/apps?new_app=1&manifest_json=${encodeURIComponent(JSON.stringify(manifest))}` plus `manifestJson` & `manifestYaml` copy fallbacks.
  - `slackAppStepUrl(step, { appId, manifestUrl })`: pre-targeted URLs for `guide-browser` step cards (`create-app` -> manifest URL; `install-app` -> `https://api.slack.com/apps/${appId}/oauth`; `socket-mode` -> `https://api.slack.com/apps/${appId}/general`).
- **Scope Capability Evaluator**:
  - `evaluateSlackScopes(grantedScopes: readonly string[])` -> derives capability booleans (`canChat`, `canFiles`, `canReact`, `canReadChannels`, `canJoinChannels`, `canPins`, `canCanvas`, `canLists`, `canCustomizeMirror`, `missingCoreScopes`) directly from Slack's `x-oauth-scopes` response header.
- **Secret Page Matcher**:
  - `isSlackSecretPage(url: string): boolean`: returns `true` for `https://api.slack.com/apps/*/oauth*` and `https://api.slack.com/apps/*/general*` (mirrors `isGoogleClientsPage` in `src/shared/google/google-setup-run.ts:141`).

#### [NEW] `src/shared/slack-local/local-slack-setup-run.ts`, `local-slack-setup-card.ts`, `local-slack-setup-card-view.ts`, `local-slack-setup-blocker.ts`

Mirrors `src/shared/google/google-setup-{run,card,card-view,blocker}.ts` with exact structural parity:

- **Steps (`LOCAL_SLACK_SETUP_STEPS`)**:
  1. `create-app` — Create Slack app from pre-filled manifest (captures `appId` from Slack URL `/apps/A.../` when in Orca's browser, or user clicks Done)
  2. `install-app` — Install app to workspace (or pause as `awaiting-approval` if corporate Slack requires admin review) & obtain `xoxb-` Bot Token
  3. `socket-mode` — Generate App-Level Token (`xapp-` with `connections:write`) under _Basic Information → App-Level Tokens_
  4. `connect` — Owner-only token verification (`auth.test` + `apps.connections.open`), Slack owner selection, and live connection
- **Execution Modes (`LOCAL_SLACK_SETUP_MODES`)**:
  - `'do-it-for-me'` | `'guide-here'` | `'guide-browser'` | `'unchosen'` (identical semantics to Google's `GOOGLE_SETUP_RUN_MODES`).
- **Step Statuses**: `'pending' | 'active' | 'needs-user' | 'awaiting-approval' | 'done' | 'failed' | 'skipped'`.
- **Card Kinds (`LOCAL_SLACK_SETUP_CARD_KINDS`)**:
  - `'path'` | `'scopes'` | `'progress'` | `'step'` | `'connect'` | `'connected'`
- **Journal Envelope (`localSlackSetupCardBody` / `localSlackSetupCardOf`)**:
  - Writes `{ kind: 'status', text: FALLBACK[ref.card], presentation: 'local-slack-setup', localSlackSetup: ref }` with `copy` numbering (`stampCards` / `isNewestLocalSlackSetupCard`) so re-posted waiting cards lock older copies (`"Continued further down."`) and older/mobile clients degrade cleanly to plain text.
- **Shared View-Model & Blocker Derivation (`local-slack-setup-card-view.ts`, `local-slack-setup-blocker.ts`)**:
  - Pure functions computing `localSlackSetupProgressView`, `localSlackSetupStepCardView`, `localSlackSetupBlocker` (detects `awaiting-approval`, `bot-stalled`, `missing-scopes`, `auth-error`, `disconnected`), and plain-English lines for the bot CLI (`localSlackSetupBlockerLine`, `localSlackSetupActionsLine`).

#### [NEW] `src/shared/rpc-contract/bots-local-slack-params.ts`

Zod schemas for both credential/runtime RPCs (`bots.localSlack.*`) and setup-run RPCs (`bots.localSlackSetup.*`):

- `bots.localSlack.{manifest,verifyTokens,connect,reconnectTokens,disconnect,listApps,testConnection,updateOwner,setPostAs}` (`accounts-admin`)
- `bots.localSlackSetup.{read,start,write,answer}` (mirrors `bots.googleSetup.*` — `start` & `answer` refuse agent RPC callers; `write` allows bot progression within strict actor rules)
- Regenerate `src/shared/rpc-contract/rpc-params-catalog.generated.ts` per repo RPC contract tooling.

#### [MODIFY] Bot Card Exhaustive Registry (5 minimal 1–3 line hooks)

1. `src/main/native-chat/agent-session-journal/journal-storage-bot-schema.ts`: add optional `localSlackSetup` field using `LocalSlackSetupCardRefSchema`.
2. `src/shared/agent-session/view/structured-agent-session-status-block.ts`: extract `localSlackSetup = localSlackSetupCardOf(body)` and attach it to the returned block.
3. `src/shared/native-chat/bot-cards/native-chat-bot-card-fields.ts`: add `localSlackSetup: LocalSlackSetupCardRef`.
4. `src/shared/native-chat/bot-cards/native-chat-bot-card-kind.ts`: register `localSlackSetup` in `STATUS_LINE_CARDS`.
5. `mobile/src/session/native-chat/transcript/bot-cards/mobile-native-chat-bot-cards.tsx`: add `localSlackSetup` entry to `MOBILE_BOT_CARDS` (rendering fallback status text cleanly on mobile to satisfy `NativeChatPhoneBotCardRenderers` exhaustiveness).

---

### Component 2: Phase 1 — Self-Hosted Slack Runtime & Setup-Run Engine (`src/main/slack-local/`)

All backend code lives in fork-owned `src/main/slack-local/`.

#### [NEW] `src/main/slack-local/local-slack-credential-store.ts`

Mirrors `src/main/google/google-credential-store.ts`:

- Storage layout under `path.join(orcaHomeDir(), 'slack')`:
  - `apps/<sanitizedAppId>.enc` — encrypted JSON `LocalSlackAppRecord`:
    ```ts
    export type LocalSlackAppRecord = {
      v: 1
      appId: string
      teamId: string
      teamName: string
      botToken: string // xoxb-...
      appToken: string // xapp-...
      botUserId: string // U...
      botId?: string // B...
      botDisplayName?: string
      ownerUserId: string // U... (human owner in Slack)
      ownerName?: string
      ownerAvatarUrl?: string
      grantedScopes: string[]
      postAs: 'person' | 'computer'
      connectedAt: number
      updatedAt: number
    }
    ```
- Uses `writeEncryptedCredential('Slack', ...)` and `readStoredCredentialToken('Slack', ...)` from `src/main/credentials/integration-credential-file.ts`.
- Derives `appId` reliably from the `xapp-1-<APP_ID>-...` token segment (falling back to any user/browser-captured `appId`).
- Host-local only; never replicated via `host-sync`.

#### [NEW] `src/main/slack-local/local-slack-setup-runs.ts`, `local-slack-setup-rules.ts`, `local-slack-setup-chat-cards.ts`, `local-slack-setup-host-watch.ts`

Mirrors `src/main/google/google-setup-{runs,rules,chat-cards,host-watch}.ts`:

- `LocalSlackSetupRuns`: persists one active/latest run per bot in `<userDataDir>/orca-local-slack-setup-runs.json`, maintains `revision` & `cardCopies`, emits `onChange` (wired into `src/main/bots/bot-settings-change-sources.ts` so `bots-changed` updates every open client live).
- `local-slack-setup-rules.ts`: enforces strict actor security boundaries (`'bot'` vs `'owner'`):
  - Bots cannot start in `'do-it-for-me'`, cannot answer `'take-over'`, cannot mark `'connect'` or person-owned steps `'done'`, and cannot run owner recovery (`redo`, `resume`, `start-over`, `cancel`).
  - Supports `'existing-app'` path answer (skips `create-app`, `install-app`, `socket-mode` -> immediately writes `connect` card).
  - Supports `'awaiting-approval'` step status on `install-app` (pauses run cleanly until user clicks `"Approval came through — continue"` on the card or resumes from `BotSlackCard`).
- `local-slack-setup-chat-cards.ts`: pure `localSlackSetupCardsDue(prev, next)`, `writeLocalSlackSetupCards(...)`, and `rewriteLocalSlackSetupWaitingCard(...)` using `writeInChat(..., 'local-slack-setup')`.
- `local-slack-setup-host-watch.ts`: hooks into `src/main/browser/agent-browser/agent-browser-withheld-page-text.ts` (composing cleanly with Google's predicate) so Orca's embedded browser **withholds page text** whenever `isSlackSecretPage(page.url)` is true during an active local Slack setup run — ensuring `xoxb-` / `xapp-` tokens are never exposed to the bot.

#### [NEW] `src/main/slack-local/local-slack-web-client.ts`

Direct Slack Web API client using Node 24 native `fetch` (zero new npm dependencies):

- `call(method, body, options)`: POSTs to `https://slack.com/api/${method}` with `Authorization: Bearer <token>`, parses `x-oauth-scopes` response header to refresh stored granted scopes automatically, honors HTTP `429 Retry-After` with abort-aware backoff, classifies fatal auth errors (`invalid_auth`, `token_revoked`, `account_inactive`, `not_authed`), and respects corporate `HTTPS_PROXY` / `NO_PROXY`.
- Helpers: `authTest`, `openSocketConnection`, `postMessage`, `updateMessage`, `deleteMessage`, `postEphemeral`, `addReaction`, `removeReaction`, `listUsers` (10-min cached), `getChannelInfo` (10-min cached), `uploadFile` (Slack's modern 2-step `files.getUploadURLExternal` -> raw POST -> `files.completeUploadExternal`), and `downloadPrivateFile` (**security boundary**: strips `Authorization` header on any cross-origin redirect outside `*.slack.com`).

#### [NEW] `src/main/slack-local/local-slack-socket-client.ts`

Per-app Slack Socket Mode client using `ws` (already in `package.json`):

- Calls `apps.connections.open` (`xapp-...`) -> connects `new WebSocket(wssUrl)` (corporate proxy aware).
- **Immediate `<3s` ACK**: sends `JSON.stringify({ envelope_id })` synchronously upon receipt before any async processing; deduplicates `envelope_id` + `event_id` in a 5-min / 2,000-entry LRU.
- Handles `disconnect` (`refresh_requested` / `warning` -> seamless reconnect; `link_disabled` -> `'auth_error'`), 30s ping/15s pong App Nap-guarded keepalive (matching `src/main/connector-cloud/connector-wake-socket.ts`), jittered exponential backoff (1s -> 60s), and `wakeFromSleep()` via Electron `powerMonitor.on('resume')`.

#### [NEW] `src/main/slack-local/local-slack-inbound.ts`

Translates Socket Mode envelopes into `ExternalConversationSeam` deliveries:

- Handles `events_api` (`app_mention`, `message` for DMs & linked threads) and `interactive` (`block_actions` for Stop button -> `seam.cancel`, prompt buttons -> `seam.answer`, `--choice` buttons -> `seam.send`).
- Deduplicates `app_mention` + `message` double-delivery on `${teamId}:${channel}:${ts}` via LRU + `seam.receipts`.
- Drops self-messages (`event.user === app.botUserId` / `bot_id`) and noise subtypes (`message_changed`, `message_deleted`, etc.; allows `file_share` and `thread_broadcast`).
- Routes channel threads to `{ source: 'slack', externalId: "${teamId}:${channel}:${threadTs}:${botUserId}" }` (`kind: 'bot'`, enforcing `link.muted` so muted threads wake only on `@mention`); routes owner DMs to `kind: 'bot-chat'` and member DMs to `kind: 'bot'` with `opener.dm = true`.
- **Local "Who can ask" enforcement**: admits `app.ownerUserId` (`role: 'owner'`) and `bot.members` matching `(source: 'slack', workspaceId: teamId)` (`role: 'member'`); rejects outsiders locally via `chat.postEphemeral` (channels) or DM reply without ever touching `ExternalConversationSeam`.
- Formats inbound image attachments as `[image: name, file F...]` so `connectorAskerImages` ingests them cleanly; stamps `transport: 'local'` on the `ExternalConversationLink`.

#### [NEW] `src/main/slack-local/local-slack-outbound.ts`

Watches `ExternalConversationSeam` (safe alongside `ConnectorCloud`: `ConversationEvents` holds a `Set<ConversationWatchListener>` at `src/main/external-conversations/external-conversation-events.ts:155`):

- Filters strictly to conversations owned by `LocalSlackService`.
- Handles `turn-started` (posts `"Thinking…"` + Block Kit Stop button), `activity` (updates status via `chat.update` using `connector-turn-activity-line.ts` + `redactLocalPaths`), `workers`, `prompt` (Block Kit approval/question buttons, updated when answered), and `turn-ended` (clears status message, scrubs local paths, converts markdown via `src/shared/connectors/slack-message-markup.ts`, chunks cleanly around ~3,800 chars, posts reply).
- Exposes explicit `reply(...)` (with idempotent `replyId`, `review`, `--choice` Block Kit buttons, and staged file uploads), `react(...)`, and `postLeaveLine(...)`.

#### [NEW] `src/main/slack-local/local-slack-service.ts`

Host-level singleton orchestrating all local Slack apps on desktop, `orca serve`, and `orcad`:

- Reconciles running `LocalSlackSocketClient` instances on startup and on `runtime.onBotsWritten(...)`; attaches `LocalSlackOutbound` to `ExternalConversationSeam` lazily only when at least one local Slack app is configured.
- Exposes ownership predicates (`ownsBotTeam`, `ownsConversation`), setup/management methods (`verifyTokens`, `connect`, `reconnectTokens`, `disconnect`, `listApps`, `testConnection`, `updateOwner`, `setPostAs`, `stateForBot`, `searchMembers`), and conversation helpers (`downloadAskerImage`, `nameChannel`).

#### [NEW] `src/cli/bots/bot-local-slack-setup.ts` + `src/cli/specs/bot-local-slack-setup.ts`

Mirrors `src/cli/bots/bot-google-setup.ts`:

- `orca bot slack-setup show | start | step <step> <active|done|skipped|failed> | need-user <step> --note <text> | set --app-id <id> | done | fail <reason>`
- Enables the bot in `do-it-for-me` / `guide-here` / `guide-browser` modes to move the host-persisted setup run forward cleanly and receive blocker/recovery context.

---

### Component 3: Minimal Upstream Host Seam Hooks (Phase 1)

Every touch in upstream-owned files is a tiny, comment-free seam hook (`LOCAL-PATCHES.md`):

1. `src/main/runtime/orca-runtime.ts`: Add `getLocalSlackService()` / `setLocalSlackService(...)`.
2. `src/main/connector-cloud/connector-host-install.ts`: Instantiate & start `LocalSlackService` unconditionally (outside `if (connector)` alongside `LocalWebhooks`) and register cleanup in `stops`.
3. `src/main/bots/bot-settings-change-sources.ts`: Subscribe `localSlackSetupRuns().onChange(changed)` alongside `googleSetupRuns().onChange(changed)`.
4. `src/main/browser/agent-browser/agent-browser-withheld-page-text.ts` / `src/main/google/google-setup-host-watch.ts`: Support composable page-text withholding predicates (a `Set` of predicates instead of a single slot) so Google and local Slack both protect their secret pages simultaneously.
5. `src/main/external-conversations/external-conversations-install.ts`: Route `askerImages.read`, `nameChannel`, and `leaveLines` to `localSlack` when `ownsConversation` / `hasBot` is true.
6. **Zero-Cloud-Leakage Guards in `src/main/connector-cloud/`**:
   - `src/main/connector-cloud/connector-places.ts`: `connectorBots()` uses `botCloudSlackApps(bot)` and strips members belonging to local Slack workspaces.
   - `src/main/connector-cloud/connector-turn-events.ts`: Filter out local Slack entries from snapshot & live event forwarding.
   - `src/main/connector-cloud/bot-avatar-sync.ts`: Check `botCloudSlackApps(bot)` only.
   - `src/main/connector-cloud/connector-triggers.ts`: Exclude local Slack automation triggers from `PUT /v1/connector/hello`.
7. **[NEW] `src/main/runtime/rpc/methods/bots-local-slack.ts`** + **`src/main/runtime/rpc/methods/bots-local-slack-setup.ts`**: Register `bots.localSlack.*` and `bots.localSlackSetup.*` RPC handlers (sending hidden `'card-answer'` turns via `runtimeBotChats(runtime).sendToChat(botId, ..., 'card-answer')` exactly like `src/main/runtime/rpc/methods/bots-google-setup.ts:100`).
8. `src/main/runtime/rpc/methods/bots-slack.ts`: Merge/delegate `bots.slack.{state,members,remove,setPostAs}` to `localSlack` for local workspaces even when signed out of Orca Cloud.
9. `src/main/runtime/rpc/methods/connectors/connector.ts`, `src/main/runtime/rpc/methods/connector-react.ts`, `src/main/runtime/rpc/methods/connector-leave-thread.ts`, `src/main/runtime/rpc/methods/bots-connectors.ts`: Intercept local Slack conversations in `connector.{reply,react,leaveThread}` (including `CONNECTOR_REPLY_HTML_PAGE_AS_FILE`) and merge local Slack readiness/workspaces in `bots.connectors`.

---

### Component 4: Phase 1 — Reusable Setup-Card Primitives, In-Chat Slack Cards & Settings UI

All UI follows `docs/STYLEGUIDE.md` tokens and shadcn primitives in `src/renderer/src/components/ui/`.

#### [NEW] `src/renderer/src/components/bots/setup-cards/BotSetupCardPrimitives.tsx`

Fork-owned reusable visual primitives built on top of `NativeChatCardFrame` / `NativeChatCardAvatar` / `NativeChatCardActions` (matching `src/renderer/src/components/bots/google/setup-cards/GoogleSetupCardParts.tsx` 1:1 without modifying upstream Google files):

- `BotSetupCardFrame` (`icon`, `heading`, `trailing`, `title`, `footer`, `children`)
- `BotSetupChoiceRow` (`title`, `note`, `leading`, `chosen`, `locked`, `onChoose`)
- `BotSetupReceipt` (`text`, `onChange`) — right-aligned `✓ Chose … · Change` under answered cards
- `BotSetupStepMark` (`index`, `status` — numbered circle -> active ring -> filled checkmark / warning ring)
- `BotSetupStepNotes` (`notes` — numbered list with bold keyword emphasis via `<Trans>`)

> Designed explicitly so **Local Slack** uses these primitives today, and **Photon** and **Webhooks** can adopt the exact same primitives + host-persisted setup-run pattern next.

#### [NEW] `src/renderer/src/components/bots/slack-local/SlackHostChoiceDialog.tsx`

Mirrors `src/renderer/src/components/bots/google/GoogleHostChoiceDialog.tsx`:

- Radio option 1: **Self hosted** (`value="self"`) — _"Your own Slack app over Socket Mode. No Orca account required; messages stay between your computer and Slack."_
- Radio option 2: **Orca hosted** (`value="orca"`) — _"Managed through Orca Cloud. Requires an Orca account."_
- Defaults to `'self'` when signed out of Orca Cloud (or if the bot already has a local Slack app).
- Footer:
  - Left ghost button: **"Already have a Slack app"** -> starts the in-chat setup run and immediately answers `path: ['existing-app']` to jump straight to the `connect` card (exact analog of Google's `"Import file"` button in `GoogleHostChoiceDialog.tsx:76-79`).
  - Right buttons: **Cancel** + **Continue** -> for `'self'`, calls `startLocalSlackSetupInChat(bot, 'add-connector')` and switches focus to the bot's chat; for `'orca'`, opens the existing `BotSlackSetupDialog`.

#### [NEW] `src/renderer/src/components/bots/slack-local/setup-cards/`

Full suite of live in-chat cards subscribing to `useLocalSlackSetupRun(bot, runId)` (refreshed on `bots-changed`):

1. **`local-slack-setup-run-store.ts`**: Store & RPC helpers (`startLocalSlackSetupInChat`, `answerLocalSlackSetup`, `stopLocalSlackSetup`, `useLocalSlackSetupRun`, `useLocalSlackSetupBlocker`).
2. **`LocalSlackSetupChatCard.tsx`**: Dispatcher card wired into `src/renderer/src/components/native-chat/NativeChatBotCardSurface.tsx` (`localSlackSetup: (card, { fallback }) => <LocalSlackSetupChatCard card={card} fallback={fallback} />`). Shows `"This Slack setup ended."` for superseded runs and enforces `isNewestLocalSlackSetupCard(run, card)` so older copies show `"Continued further down."`.
3. **`LocalSlackSetupChoiceCards.tsx`**:
   - **`LocalSlackSetupPathCard`**: _"How should we set it up?"_ (`Do it for me` / `Guide me here` / `Guide me in my browser`), footer `"Already have a Slack app"` + `"Not now"`, locks with `BotSetupReceipt`.
   - **`LocalSlackSetupScopesCard`**: _"What should `<bot>` be able to do in Slack?"_ (Core chat always enabled; optional checkboxes for `Channel CLI tools` and `Mirror your Orca messages (chat:write.customize)` with concise corporate explanations), locks with `BotSetupReceipt`.
4. **`LocalSlackSetupProgressCards.tsx`**:
   - **`LocalSlackSetupProgressCard`**: Live 4-step list (`Create Slack app`, `Install to workspace`, `Enable Socket Mode & App Token`, `Connect & verify`), `"Working"` spinner / `"Waiting for you"` / `"Waiting for admin approval"` / `"Done"` / `"Stopped"`, `"Let me do this one"`, `"Stop setup"`, and `LocalSlackSetupBlockerPanel` (1-click recovery when stuck or resuming after admin approval).
   - **`LocalSlackSetupStepCard`**: _"Your turn · N of 4"_ with `BotSetupStepNotes`, `"Open in browser"` (pre-targeted manifest URL or `api.slack.com/apps/<appId>/...`), `"Copy manifest JSON"` button on `create-app`, `"Waiting for admin approval"` pause button on `install-app`, `"Done"`, and `"Take over from here"`.
5. **`LocalSlackSetupConnectCards.tsx`**:
   - **`LocalSlackSetupConnectCard`** (**owner-only — secrets never reach the bot**):
     - Password-masked `xoxb-` (Bot User OAuth Token) and `xapp-` (App-Level Token) fields with inline prefix validation and **clipboard auto-detection on window focus return** (reusing the crisp clipboard UX from `src/renderer/src/components/bots/slack/SlackConfigTokenForm.tsx`).
     - Live **Verify** step calling `bots.localSlack.verifyTokens` -> displays Workspace name, `@BotName`, Socket Mode `"Connected"` badge, and granted-scopes check (flagging any missing core scopes on a pre-existing app).
     - Inline **"Who are you in Slack?"** searchable user picker (populated from `users.list`, pre-selecting any email match) -> **Connect** button -> saves encrypted tokens, starts Socket Mode, locks card with `✓ Connected to <Workspace>`, and wakes the bot via secret-free `'card-answer'`.
   - **`LocalSlackSetupConnectedCard`**:
     - Shows Workspace name, `@BotName`, live Socket Mode `"Connected"` status, granted capability summary (with inline fix guidance for missing optional scopes), **"Save bot icon PNG"** + **"Open Slack App Settings"** (`https://api.slack.com/apps/<appId>/general`), **"Who can ask"** link, and `SlackTryItPreview`.

#### [NEW] `src/renderer/src/components/bots/slack-local/LocalSlackAppsSettings.tsx`

Mounted inside `LocalGroup` / `LiveServerGroup` in `src/renderer/src/components/settings/bots/BotSettingsGroups.tsx` alongside `GoogleAccountSettings`:

- Lists all host-local Slack apps (`bots.localSlack.listApps`), live Socket Mode connection status badge, bound bot(s), and actions: **Test connection**, **Update tokens**, **Change Slack owner**, **Open Slack App Settings**, **Set up a new app** (launches in-chat setup in the bot's chat, mirroring `useGoogleSetupStart`), and **Remove**.

#### [MODIFY] Minimal Upstream UI Hooks

1. `src/renderer/src/components/native-chat/NativeChatBotCardSurface.tsx`: Add `localSlackSetup` to `DESKTOP_BOT_CARDS`.
2. `src/renderer/src/components/native-chat/NativeChatConnectorOfferCard.tsx`: In `SlackOffer`, recognize local Slack workspaces without showing Orca Cloud sign-in pause warnings, and offer `"Resume setup"` if an active/paused local Slack setup run exists.
3. `src/renderer/src/components/bots/ConnectorSetupDialogs.tsx`: Route `start('slack')` to `SlackHostChoiceDialog` (or jump directly to the bot's chat if a local Slack setup run is already active/paused for admin approval).
4. `src/renderer/src/components/bots/bot-connectors.ts`: Allow `slack` in `useBotConnectorState(bot)` when host advertises `LOCAL_SLACK_CAPABILITY` OR `BOTS_CONNECTORS_RUNTIME_CAPABILITY`.
5. `src/renderer/src/components/bots/BotCloudSignInNotice.tsx`: Update `usesOrcaCloud` to check `botCloudSlackApps(bot).length > 0`.
6. `src/renderer/src/components/bots/slack/BotSlackCard.tsx`: Show `"Self hosted"` indicator & live Socket Mode status for `mode === 'local'` workspaces; never show Orca Cloud `"Signed out — paused"` for local apps; show `"Resume setup"` when a run is active/awaiting approval (with `"Stop setup"` link, mirroring `BotGoogleCard.tsx:156`).
7. `src/renderer/src/components/settings/bots/BotSettingsGroups.tsx`: Render `<LocalSlackAppsSettings hostId={hostId} />` in the per-host section alongside `<GoogleAccountSettings />`.

---

### Component 5: Phase 2 — Local `orca slack` CLI Tools (`LocalSlackActions`)

Gives bots full `orca slack ...` CLI parity with zero Orca Cloud dependency.

#### [NEW] `src/main/slack-local/local-slack-actions.ts`

Executes `ConnectorAct` verbs directly via `LocalSlackWebClient` when targeting a local Slack workspace/conversation:

| `orca slack` Verb         | Slack Web API Method(s)                                        | Required Bot Scope(s)                                                            | Notes                                                                                                                                                                                    |
| ------------------------- | -------------------------------------------------------------- | -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `capabilities`            | _(local)_                                                      | —                                                                                | Returns `{ sources: [{ source: 'slack' }] }` + local feature flags                                                                                                                       |
| `places`                  | `conversations.list`                                           | `channels:read`, `groups:read`                                                   | Lists local Slack workspace + visible channels as `slack:<teamId>:workspace` / `slack:<teamId>:<channelId>`                                                                              |
| `find` (channel/person)   | `conversations.list`, `users.list`                             | `channels:read`, `groups:read`, `users:read`                                     | Fuzzy matches `#channel` or `@person` locally; parses Slack archive links                                                                                                                |
| `find --search`           | _(platform limit)_                                             | —                                                                                | Slack's `search.messages` requires a user token (`xoxp-`), not a bot token (`xoxb-`). Return a clear refusal guiding the bot to `orca slack read <channel>` instead of failing silently. |
| `check`                   | `conversations.info`, `conversations.join` (`--join`)          | `channels:read`, `groups:read`, `channels:join`                                  | Channel metadata, topic, membership, and thread root                                                                                                                                     |
| `read`                    | `conversations.history`, `conversations.replies`, `files.info` | `channels:history`, `groups:history`, `im:history`, `mpim:history`, `files:read` | Resolves user names & `[file: ...]` refs; supports `--limit`, `--before`                                                                                                                 |
| `read --download`         | `files.info` + local loopback stream                           | `files:read`                                                                     | Serves bytes via short-lived single-use `127.0.0.1` ticket URL matching `src/cli/slack/slack-action-files.ts` with zero CLI protocol changes                                             |
| `post`                    | `chat.postMessage` / `chat.scheduleMessage` (`--at`)           | `chat:write`                                                                     | Idempotent `postId` guard; scrubs local paths via `redactLocalPaths`                                                                                                                     |
| `react`                   | `reactions.add` / `reactions.remove`                           | `reactions:write`                                                                | Supports `--remove`                                                                                                                                                                      |
| `edit` / `delete`         | `chat.update` / `chat.delete`                                  | `chat:write`                                                                     | Bot's own messages                                                                                                                                                                       |
| `attach`                  | `files.getUploadURLExternal` + `files.completeUploadExternal`  | `files:write`, `chat:write`                                                      | Stages via short-lived local `127.0.0.1` upload receiver matching `files.direct`                                                                                                         |
| `reply` (choices / files) | `chat.postMessage` + `files.*`                                 | `chat:write`, `files:write`                                                      | Supports `--choice` Block Kit buttons and `--file` / HTML-pages-as-files                                                                                                                 |
| `pin`                     | `pins.add` / `pins.remove`                                     | `pins:write`                                                                     | Checks `grantedScopes` first; returns actionable hint if omitted                                                                                                                         |
| `canvas`                  | `canvases.create` / `conversations.canvases.create`            | `canvases:write`                                                                 | Checks `grantedScopes` first                                                                                                                                                             |
| `list`                    | `slackLists.create`                                            | `lists:write`                                                                    | Checks `grantedScopes` first                                                                                                                                                             |
| `scheduled`               | `chat.scheduledMessages.list` / `chat.deleteScheduledMessage`  | `chat:write`                                                                     | Lists or cancels (`--cancel <id>`) scheduled messages                                                                                                                                    |

#### [MODIFY] `src/main/runtime/rpc/methods/connector-act.ts`

Add a surgical intercept right after bot-session & look-around checks (lines 122–134) and **before** `orcaCloudNeedsSignIn` / `!cloud` checks (lines 135–147):

- For `capabilities` / `places`: return local Slack results directly when Orca Cloud is signed out/absent, or merge when both are active.
- For any Slack-targeted verb (`slack:...` ref, Slack URL, or active local Slack conversation): dispatch directly to `localSlack.act(...)`.

---

### Component 6: Phase 3 — Local Slack Mirror, Post-As & Local Automation Triggers

#### [NEW] `src/main/slack-local/local-slack-mirror.ts`

Implements the exact `SlackMirrorCloud` interface consumed by `src/main/external-conversations/slack-mirror.ts` so held-turn sequencing, `NativeChatSlackMirror*` UI, and retry machinery work unchanged:

- `mirrorStatus(botId, conversation)`: calls `conversations.info` -> `{ external: Boolean(channel.is_ext_shared), blocked: channel.is_archived ? 'thread_unavailable' : undefined, canCustomize: grantedScopes.includes('chat:write.customize') }`.
- `mirrorPost(botId, req)`: posts via `chat.postMessage` with `username` & `icon_url`/`icon_emoji` (`person` vs `computer`) when `chat:write.customize` is granted; falls back cleanly to a prefixed blockquote `"*<Name> (via Orca):*\n..."` if omitted.
- `mirrorFiles` / `mirrorDelete`: uses `files.getUploadURLExternal` + `files.completeUploadExternal` and `chat.delete`.

#### [MODIFY] `src/main/external-conversations/external-conversations-install.ts`

Pass a composite `SlackMirrorCloud` router to `new SlackMirror(...)` delegating local Slack conversations to `localSlack.mirrorAdapter()` and cloud conversations to `runtime.getConnectorCloud()`.

#### [NEW] `src/main/slack-local/local-slack-triggers.ts`

Evaluates Slack automation event triggers locally from the Socket Mode event stream (mirroring `src/main/google/google-trigger-runtime.ts` and `src/main/connector-cloud/connector-triggers.ts`):

- Matches channel, mention/keyword, and sender filters (`from` / `fromOwner` / `onOwnerMessage`) using `triggerRunEvent`.
- Deduplicates via `DeliveryReceipts` (`event_id`), executes `runtime.runAutomationForEvent(...)`, and binds `inThread: true` runs via `seam.adoptRun(key, chat, text)`.

---

## Reusability Roadmap: Aligning Photon & Webhooks Next

Because this plan builds reusable fork-owned primitives (`BotSetupCardPrimitives.tsx`) and follows Google's exact host-persisted setup-run + journal-card + hidden `'card-answer'` architecture, bringing **Photon** and **Webhooks** inline becomes a clean follow-up with zero rework:

- **Photon (iMessage / Spectrum)**: Can replace its form-heavy modal (`PhotonConnectForm` / `PhotonSpectrumConnectForm`) with a `photonSetup` card kind in `STATUS_LINE_CARDS` using `BotSetupCardPrimitives` (`path` [Owner Photon vs. BYO Spectrum] -> `connect` [owner-only secret capture] -> `connected` [live channel status + try-it]).
- **Local Webhooks / `gh webhook forward`**: Can adopt a `webhookSetup` card kind (`path` [Local endpoint vs. GitHub forwarding] -> `progress` [`gh` auth check + `cli/gh-webhook` install] -> `ready` [live URL + copyable test `curl` + trigger link]) right inside the bot's chat.

---

## Cross-Cutting Concerns

- **Cross-Platform Support (macOS / Linux / Windows)**: Node 24 native `fetch`, `ws`, and `integration-credential-file.ts` (`safeStorage` + `0o600` atomic writes). Zero OS-specific shell commands; `powerMonitor.on('resume')` guarded for Electron only.
- **Remote / Paired Hosts**: All `bots.localSlack.*` and `bots.localSlackSetup.*` RPCs route through `botTarget(bot)` / `botHostTarget(hostId)`. In-chat setup runs persist on the bot's host and sync live across desktop, paired web client, and mobile via `bots-changed` + journal status items.
- **Mobile**: `BotSlackLinkSchema` only adds optional `mode?: 'cloud' | 'local'`; `MOBILE_BOT_CARDS` explicitly handles `localSlackSetup` with clean fallback text so mobile typechecks and displays setup state safely.
- **Folder Workspaces**: Bots live in `~/.orca/bots/<folder>` folder workspaces; zero git worktree assumptions.
- **Host Settings Replication (`docs/reference/host-settings-replication.md`)**: Local Slack credentials are **host-local only** (never added to `host-sync` replication ports), matching Google (`~/.orca/google/`).

---

## Verification Plan

Per repo test rules (`AGENTS.md`), commit focused automated tests **only** for high-value invariants (security boundaries, zero-cloud-leakage, actor rules, protocol/state-machine correctness, credential persistence), and prove UI/end-to-end behavior live via Electron CDP screenshots and real Slack testing.

### Automated Tests

Run targeted suites while iterating (`timeout 900 pnpm test <file> --maxWorkers=2`), and run fork gates (`timeout 900 pnpm check:changed` and `node local/gate-lint.mjs --fast`) before opening a PR:

1. **Zero-Cloud-Leakage Invariant (`src/main/slack-local/local-slack-cloud-isolation.test.ts`)**:
   - Proves a local-only Slack bot yields `botHasConnector(bot) === false` and `hostNeedsConnector(...) === false`.
   - Proves a mixed cloud + local bot strips local Slack apps, members, triggers, and `ConversationEvent`s from `connectorBots()`, `connectorTriggers()`, and `ConnectorTurnEvents`.
2. **Setup-Run State Machine & Actor Security (`src/main/slack-local/local-slack-setup-rules.test.ts`)**:
   - Proves bots cannot start in `do-it-for-me`, cannot answer `take-over`, cannot finish `connect` or person-owned steps, and cannot invoke owner recovery actions.
   - Proves `existing-app` skips directly to `connect`, `awaiting-approval` pauses/resumes across restarts, `stampCards` locks older copies, and `isSlackSecretPage` withholds page text on `/apps/*/oauth` and `/apps/*/general`.
3. **Socket Mode Protocol & Inbound Security (`src/main/slack-local/local-slack-socket-and-inbound.test.ts`)**:
   - Local `ws.WebSocketServer` + fake HTTP Slack API server on `127.0.0.1`: proves immediate `<3s` `envelope_id` ACK, deduplication of `envelope_id` and `app_mention` + `message` (`channel:ts`), `disconnect` (`refresh_requested`) rotation, self-message loop drop, local "Who can ask" outsider refusal, and muted thread wake-on-mention.
4. **Credential Store & Manifest/Scope Codec (`src/main/slack-local/local-slack-credential-store.test.ts`, `src/shared/slack-local/local-slack-manifest.test.ts`)**:
   - Encrypted round-trip & `CredentialDecryptionError` on corrupt ciphertext; manifest URL builder, token classifier (`xoxb-`/`xapp-` vs rejected `xoxp-`/`xoxe-`), `x-oauth-scopes` parser, and cross-origin redirect header stripping in `downloadPrivateFile`.
5. **Phase 2 & 3 Invariants**:
   - `src/main/slack-local/local-slack-actions.test.ts`: Local `connector.act` routing without `ConnectorCloud`, scope-missing refusals, `CONNECTOR_REPLY_HTML_PAGE_AS_FILE`.
   - `src/main/slack-local/local-slack-mirror-and-triggers.test.ts`: `SlackMirror` held-turn sequencing with `LocalSlackMirrorAdapter` and local trigger matching + `inThread` adoption.

### Live Electron UI & End-to-End Verification

1. **Electron CDP UI Validation** (`$electron` skill, `ORCA_BACKGROUND_LAUNCH=1`, hidden renderer — never stealing focus):
   - Launch Orca NP **signed out** of Orca Cloud.
   - Verify **Add Connector -> Slack** opens `SlackHostChoiceDialog` with **"Self hosted"** selectable and zero Orca sign-in gate.
   - Capture CDP screenshots of `SlackHostChoiceDialog`, all 6 in-chat cards (`path` with locked receipt, `scopes`, live `progress` + `awaiting-approval` state, `step`, owner-only `connect`, and `connected`), `BotSlackCard`, `NativeChatConnectorOfferCard`, and `Settings -> Bots -> Local Slack Apps`.
   - Verify no `BotCloudSignInNotice` banner appears on a bot connected only to Self-Hosted Slack.
2. **Real Slack Workspace Smoke Test (Manual)**:
   - Complete an end-to-end in-chat setup in a real Slack workspace (testing both `guide-browser` and `do-it-for-me` / `guide-here` in Orca's browser, verifying token pages are withheld from the bot).
   - **Phase 1**: Owner DM + channel `@mention` -> live `"Thinking…"` status + Stop button + threaded reply, follow-ups, image attachment, reaction, `--choice` button, `orca bot reply --leave-thread`, outsider refusal, and Mac sleep/wake Socket Mode reconnect.
   - **Phase 2**: `orca bot connectors`, `orca slack find|read|post|react|attach`.
   - **Phase 3**: Native chat Slack Mirror (`<Name> (via Orca)`) and local Slack automation trigger.
   - Confirm via logs/network capture that zero requests went to `connector.orca.dev`.

---

## Implementation Order for the Executing Agent

1. **PR / Milestone 1 (Phase 1 — Core Self-Hosted Slack + Google-Style In-Chat Setup Cards)**:
   - Shared schemas, `bot-types.ts`, manifest builder, setup-run/card/blocker contracts, journal/desktop/mobile card registry (`Component 1`).
   - `src/main/slack-local/` credential store, setup-run engine + browser secret guard, Web API client, Socket Mode client, inbound/outbound handlers, service orchestrator, `orca bot slack-setup` CLI (`Component 2`).
   - Minimal upstream seams + Zero-Cloud-Leakage guards (`Component 3`).
   - `BotSetupCardPrimitives.tsx`, `SlackHostChoiceDialog.tsx`, in-chat `setup-cards/*`, `LocalSlackAppsSettings.tsx`, and minimal UI hooks (`Component 4`).
   - Phase 1 automated invariant tests + Electron CDP screenshots.
2. **PR / Milestone 2 (Phase 2 — Local `orca slack` CLI Tools)**:
   - `local-slack-actions.ts` + local loopback file staging/download + `connector-act.ts` intercept + `bots.connectors` merge (`Component 5`).
   - Phase 2 automated tests + CLI verification.
3. **PR / Milestone 3 (Phase 3 — Local Slack Mirror & Automation Triggers)**:
   - `local-slack-mirror.ts` + `local-slack-triggers.ts` + `external-conversations-install.ts` mirror router (`Component 6`).
   - Phase 3 automated tests + live mirror/trigger verification.
4. **Follow-up Plans (Separate PRs)**:
   - Align Photon and Local Webhooks setup flows onto `BotSetupCardPrimitives.tsx` + host-persisted setup runs.

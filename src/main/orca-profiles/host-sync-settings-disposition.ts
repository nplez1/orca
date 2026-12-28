import type { GlobalSettings } from '../../shared/settings/global-settings-types'

/** What host-settings replication does with one `GlobalSettings` property. */
export type SettingsFieldHostSyncDisposition =
  /** The main's value wins and the host applies it. */
  | 'replicated'
  /** Never leaves or arrives: it describes *this* machine. */
  | 'hostLocal'
  /** Fills a host that has nothing, and never overwrites a deliberate local value. */
  | 'replicatedOnlyIfEmpty'

/**
 * The `onHostSync` audit of every persisted setting: what one machine replicates to another.
 *
 * The three questions that decide a key, in order:
 *
 * 1. **Does the value name something only this machine has?** A path, a shell binary, an installed
 *    editor, a WSL distro, a GPU, an emulator device, an SSH target, a proxy for this network, the
 *    pairing address of this machine — those are `hostLocal`, because the same value on another host
 *    is either meaningless or actively wrong. This is the fork's own `hostLocal` example list, applied
 *    key by key, and it is why `terminalDefaultShell` is host-local while `terminalFontSize` is not:
 *    one names a binary, the other a preference.
 * 2. **Does the value record that this install already did something once?** `…Defaulted…`,
 *    `…Migrated…`, `…Seed`, `…Dismissed`, "…shown" and the history maps are
 *    `replicatedOnlyIfEmpty`-or-`hostLocal` bookkeeping. Copying a `…Migrated` flag to a fresh host
 *    would suppress that host's own migration, so those are `hostLocal` rather than
 *    `replicatedOnlyIfEmpty`; a history map is `replicatedOnlyIfEmpty`, because it should fill a host
 *    that has none and never overwrite one the user built.
 * 3. **Otherwise it is a deliberate preference or connection** — appearance, editor, terminal
 *    appearance, notifications, agent defaults, task sources, feature flags, skip-confirmation
 *    choices — and it is `replicated`, so a new machine is configured the way the user already
 *    configured the old one.
 *
 * The arguable calls, named so a reviewer can disagree with a specific one rather than the scheme:
 *
 * - `terminalGpuAcceleration`, `keepComputerAwakeWhileAgentsRun`, `computerAwakeMode` and
 *   `experimentalEphemeralVms` are `hostLocal`: each is a hardware or power decision, and the same
 *   answer on a machine without the hardware is a bug the user sees as a crash or a flat battery.
 * - `httpProxyUrl`, `httpProxyBypassRules` and `electronHttp1CompatibilityMode` are `hostLocal`: a
 *   laptop's corporate proxy and its HTTP/1 workaround do not describe a machine on another network.
 * - `codexManagedAccounts` and `claudeManagedAccounts` are `replicated` while the four
 *   `active…ManagedAccountId(sByRuntime)` keys are `hostLocal`: the list of accounts is the user's, but
 *   which one is *active* resolves against what is installed here.
 * - `opencodeSessionCookie` is `replicated` and is a secret living in a settings file rather than in
 *   the credential stores. It is in scope for the same reason the API keys are, and it is the one
 *   entry here that the credentials policy does not yet cover — see the note at the end.
 * - `telemetry` is `replicated`: consent is a decision the user made, not a property of the machine.
 * - `defaultRepoSelection` is `hostLocal` because a repository registration is host-local, so a
 *   default selection naming one cannot travel; `defaultLinearTeamSelection`, `defaultJiraBoard`,
 *   `defaultJiraBoards` and
 *   `defaultTaskSource` are `replicated` because they name an integration rather than a local path.
 * - `agentCmdOverrides`, `agentStateRulesPath`, `codexSessionSourceHome` and `devPluginPaths` are
 *   `hostLocal`: each is a filesystem path or an executable that exists on the main and may not exist
 *   on the host, which is the same reason `terminalDefaultShell` is host-local.
 *
 * Not covered by this audit: whether a `replicated` value is *safe* to send. That is the credentials
 * policy in `src/main/host-sync/`, which refuses a sealed value on a host that cannot seal it; a
 * settings value has no equivalent protection today, which is why the inventory is a contract rather
 * than an implementation.
 */
import { HOST_SYNC_DISPOSITION_ROWS_A } from './host-sync-settings-disposition-rows-a'
import { HOST_SYNC_DISPOSITION_ROWS_B } from './host-sync-settings-disposition-rows-b'

export const GLOBAL_SETTINGS_HOST_SYNC_DISPOSITION = {
  ...HOST_SYNC_DISPOSITION_ROWS_A,
  ...HOST_SYNC_DISPOSITION_ROWS_B,
  // 2026-11-24 sync: upstream added these eight keys, classified here so the resolution stays in the
  // file the typecheck named; the two halves above are unchanged.
  // Why replicated, like `pluginSystemDefaultedOn`: a one-shot marker of a choice the user made, which
  // a host that has not seen it should follow rather than re-decide.
  agentDefaultSurfaceChosen: 'replicated',
  nativeChatAutoContinueAfterUsageLimitDefaultedOn: 'replicated',
  // Why replicated: a feature flag, like `experimentalAppRail`; the shared-servers cap is a preference.
  experimentalSharedCodexServers: 'replicated',
  // Why replicated: a skip-confirmation choice, like every other `skip…Confirm` key.
  skipDeleteChatConfirm: 'replicated',
  // Why replicated: which sign-in a chat on the Google account method uses is a preference; the
  // project it signs in against (`antigravityChatAuth`) stays host-local.
  antigravityGoogleSignIn: 'replicated',
  // Why hostLocal: upstream calls it host-owned — each host updates the server it installed, so the
  // main's answer would overwrite a host's own.
  antigravityServerAutoUpdateEnabled: 'hostLocal',
  // Why hostLocal: a pairing interface is this machine's own network interface, like
  // `mobilePairingCustomAddresses` and `machineName` next to it — meaningless or wrong on another host.
  runtimePairingInterface: 'hostLocal',
  // Why hostLocal: a caption cache keyed by `host|bot|avatar`, so every entry describes a picture this
  // machine made.
  generatedAvatarDescriptions: 'hostLocal',
  // 2026-11-30 sync: upstream added these thirteen keys, classified here rather than in a rows half so
  // the resolution stays in the file the typecheck named.
  // Why replicated: a switch preference, like `claudeAccountSwitchRunningSessions` next to it in rows-b.
  antigravityAccountSwitchRunningSessions: 'replicated',
  // Why replicated: a naming-agent preference, like `nativeChatAutoName`.
  antigravityChatNaming: 'replicated',
  // Why replicated: how this install updates itself is a preference, like `pluginUpdatePolicy`.
  automaticUpdateMode: 'replicated',
  // Why replicated: an update-check preference, like `agentStatusHooksEnabled`.
  checkAgentCliUpdates: 'replicated',
  // Why replicated: deletion preferences, like `deleteChatHistoryWithWorkspace` beside them in rows-b.
  deleteAgentTranscriptsWithWorkspace: 'replicated',
  deleteOrcaChatsWithWorkspace: 'replicated',
  // Why replicated: a feature flag, like `experimentalAppRail`.
  experimentalActivityCenter: 'replicated',
  // Why hostLocal: frozen per install at first load, like `floatingTerminalCwdMigratedToAppWorkspace`.
  floatingWorkspaceInSettings: 'hostLocal',
  // Why replicated: a composer preference, like `nativeChatTurnDiffSummary`.
  nativeChatComposerDetails: 'replicated',
  // Why replicated: a settings-page button preference, like `showSkillsButton`.
  showPluginsButton: 'replicated',
  // Why replicated: terminal appearance, like `terminalLigatures`.
  terminalBoldBrightColors: 'replicated',
  // 2026-12 sync: the remaining keys upstream's merge brought in, classified here for the same reason.
  // Why replicated: the switch itself is a preference; the state it keeps below is this host's.
  automaticAccountSwitching: 'replicated',
  // Why hostLocal: each names a cooldown, a cut already handled, or the person's last pick for
  // *this* host's accounts, which are themselves host-local in rows-b.
  accountCooldowns: 'hostLocal',
  automaticAccountSwitchHandledCuts: 'hostLocal',
  automaticAccountSwitchFloors: 'hostLocal',
  // Why hostLocal: a read-only upgrade floor carried over from this install's old settings.json.
  automaticAccountSwitchHistory: 'hostLocal',
  pausedAccounts: 'hostLocal',
  providerAccountOrder: 'hostLocal',
  // Why hostLocal: a UNC share host this machine's user allowed, like `httpProxyBypassRules`.
  allowedUncHosts: 'hostLocal',
  // Why replicated: a feature flag, like `experimentalAppRail`.
  agentBrowserUseEnabled: 'replicated',
  // Why replicated: app-rail appearance, like `leftSidebarAppearanceMode`.
  appRailAutoHide: 'replicated',
  // Why replicated: diff display preferences, like `diffDefaultView`.
  diffFileEncoding: 'replicated',
  diffGuessFileEncoding: 'replicated',
  // Why hostLocal: a one-shot marker of what this install already offered, like the notice flags below.
  experimentalAgentDashboardEverEnabled: 'hostLocal',
  // Why replicated: the user's own choice to keep the flag as they set it, like `pluginSystemDefaultedOn`.
  experimentalSharedCodexServersUserSet: 'replicated',
  // Why replicated: a feature flag, like `experimentalNewWorktreeCardStyle`.
  experimentalWorktreeCardV2: 'replicated',
  // Why hostLocal: a `<flag>DefaultedOn` marker frozen per install, like `floatingWorkspaceInSettings`.
  experimentalWslHostsDefaultedOn: 'hostLocal',
  // Why hostLocal: opt-in polling through this machine's own Gemini CLI, like `claudeOAuthUsageEnabled`.
  geminiCliOAuthEnabled: 'hostLocal',
  // Why hostLocal: the Git server this machine's credentials talk to, like `httpProxyUrl`.
  giteaApiBaseUrl: 'hostLocal',
  // Why replicated: composer preferences, like `nativeChatComposerDetails` above.
  nativeChatComposerMarkdown: 'replicated',
  nativeChatIdleCompaction: 'replicated',
  // Why replicated: a grouping preference; the overrides below are keyed by that host's project keys.
  projectGroupingMode: 'replicated',
  projectGroupingOverrides: 'hostLocal',
  // Why replicated: skip-confirmation choices, like every other `skip…Confirm` key.
  skipRemoveAccessConfirm: 'replicated',
  // Why hostLocal: a notice this install already showed, like `claudeCopiedSystemDefaultNoticeDismissed`.
  terminalAttentionDeprecationNotice: 'hostLocal',
  // Why replicated: terminal behaviour, like `terminalHiddenDeliveryGate`.
  terminalHiddenOutputTailReplay: 'replicated',
  // Why hostLocal: main-owned rollout state frozen at first load, like `floatingWorkspaceInSettings`.
  workspaceBoardAvailable: 'hostLocal',
  // Why hostLocal: frozen at first load, like `workspaceBoardAvailable`.
  skillsPageAvailable: 'hostLocal',
  worktreeCardStyleInSettings: 'hostLocal',
  // Why hostLocal: repo ids as this host registered them, like `defaultRepoSelection`.
  wslDriveLegacyGitRepoIds: 'hostLocal',
  // 2026-12 merge: upstream brought these in; classified here for the same reason.
  // Why replicated: update and editor preferences, like `automaticUpdateMode` and `editorWordWrap`.
  agentCliUpdateMode: 'replicated',
  browserSuggestSignInImport: 'replicated',
  editorKeybindings: 'replicated',
  editorRemoteJsonSchemas: 'replicated',
  // Why replicated: chat and browser preferences, like `nativeChatComposerDetails` and `openLinksInAppInBackground`.
  nativeChatClaudeArtifactTool: 'replicated',
  nativeChatContinueInTerminalButton: 'replicated',
  openLinksInAppPlacement: 'replicated',
  // Why hostLocal: cooldown bookkeeping against this host's usage observations, like `accountCooldowns`.
  accountFallbackCooldowns: 'hostLocal',
  // Why hostLocal: consent about hooks installed in this install's agent configs, like `pluginConsents`.
  agentHookAdmission: 'hostLocal',
  agentHookConsent: 'hostLocal',
  agentHookPrompt: 'hostLocal',
  // Why replicated: a bots behaviour preference, like other agent/bot defaults.
  botFollowUps: 'replicated',
  // Why replicated: a feature flag, like `experimentalConnectors`.
  experimentalSlackQuestionCards: 'replicated',
  // Why hostLocal: this install's Bun AOT rollout state, like `experimentalBunAotRuntime`.
  bunAotRolloutEnrolledChannels: 'hostLocal',
  experimentalBunAotRuntimeOptOut: 'hostLocal',
  // Why replicated: feature and display/chat preferences, like `experimentalActivity` and `nativeChatIdleCompaction`.
  threadRowDisplay: 'replicated',
  nativeChatBackgroundCompaction: 'replicated',
  mobileEmulatorAndroidClipboardSync: 'replicated',
  // Why hostLocal: a display/power decision of this machine, like `keepComputerAwakeWhileAgentsRun`.
  keepScreenOn: 'hostLocal',
  // Why replicated: skip-confirmation choices, like every other `skip…Confirm` key.
  skipBotAgentSwitchConfirm: 'replicated',
  // Why replicated: terminal and card presentation preferences, like `terminalLigatures` and `worktreeCardDetailsRow`.
  terminalRemotePredictiveEcho: 'replicated',
  terminalRemotePredictiveEchoStyle: 'replicated',
  worktreeCardProjectBadge: 'replicated',
  worktreeCardProjectName: 'replicated',
  // Why hostLocal: a prompt this install already showed, like `languagePackSuggestionShown`.
  agentCliAutoUpdatePromptSeen: 'hostLocal',
  // Why hostLocal: names a host this machine selects, like `activeRuntimeEnvironmentId`.
  defaultWorktreeHostId: 'hostLocal',
  // Why hostLocal: helper processes run on this machine's runtime, like `experimentalEphemeralVms`.
  experimentalBunAotRuntime: 'hostLocal',
  // Why hostLocal: a network interface and local pairing path on this machine, like `runtimePairingInterface`.
  mobilePairingInterface: 'hostLocal',
  mobilePairingRelayLocalPath: 'hostLocal',
  // Why hostLocal: rollout state frozen at first load, like `floatingWorkspaceInSettings`.
  orcaChatHistoryNoticeEligible: 'hostLocal',
  // Why hostLocal: notices and asks this install showed about this machine's WSL distros, like `wslHostOfferDismissed`.
  wslBridgeRemovalNoticesDismissed: 'hostLocal',
  wslDriveRuntimeAsk: 'hostLocal',
  wslRuntimeRetiredNoticeRepoIds: 'hostLocal',
  // 2026-12 sync: upstream settings merged into the base types; classified by the same rule.
  agentCliAutoUpdateDefault: 'replicated',
  editorHighlightAmbiguousCharacters: 'replicated',
  experimentalMacTerminalHostIdentity: 'hostLocal',
  experimentalShallowCloneRepack: 'replicated',
  legacyOpencodeGoApiKeySupersededHash: 'hostLocal',
  mobileEmulatorAndroidGpu: 'hostLocal',
  mobileEmulatorIosClipboardSync: 'replicated',
  nativeChatLinkBareGitHubReferences: 'replicated',
  nativeChatPromptSuggestionPredictor: 'replicated',
  nativeChatPromptSuggestionsFallback: 'replicated',
  nativeChatSendShortcut: 'replicated',
  skipRemovePhoneConfirm: 'replicated',
  terminalAnimateSplits: 'replicated',
  terminalEqualizeSplits: 'replicated',
  terminalEqualizeSplitsNoticePending: 'hostLocal',
  terminalQuickCommandsUnavailable: 'hostLocal',
  wslMoveKeptEditsAnswered: 'hostLocal',
  settingsFileState: 'hostLocal',
  showBotsSection: 'replicated',
  showProjectsSection: 'replicated',
  showThreadsSection: 'replicated',
  sidebarSectionsIntro: 'hostLocal'
} as const satisfies Record<keyof GlobalSettings, SettingsFieldHostSyncDisposition>

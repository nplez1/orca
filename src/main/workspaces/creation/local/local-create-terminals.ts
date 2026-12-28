import { randomUUID } from 'node:crypto'
import { createSequencedSetupAgentCommands } from '../../../../shared/agent-launch/startup/setup-agent-sequencing'
import { getSetupRunnerCommandPlatformForPath } from '../../../../shared/agent-launch/startup/setup-runner-command'
import { resolveObservedSetupLaunch } from '../../../runtime/workspaces/startup/host-setup-runner-launch'
import { isTuiAgent } from '../../../../shared/agent-launch/catalog/tui-agent-config'
import { errorMessage } from '../../../../shared/errors/error-message'
import { readableWslDistroHoldText } from '../../../../shared/remote-runtime/wsl-hosts/wsl-distro-stopped-hold'
import type {
  CreateWorktreeArgs,
  CreateWorktreeResult
} from '../../../../shared/worktree/create-types'
import type { Worktree } from '../../../../shared/worktree/types'
import type { TerminalLaunchesPart } from '../../../runtime/terminal/launch/terminal-launches-part'
import type { LocalWorktreeCreate } from './local-create-context'
import type { PreparedLocalSetup } from './local-create-setup'

export type StagedStartupResult = {
  startupTerminal?: CreateWorktreeResult['startupTerminal']
  activationSetup?: CreateWorktreeResult['setup']
  didSpawnSetup: boolean
  warning?: string
}

export function appendWorktreeCreateWarning(current: string | undefined, next: string): string {
  return current ? `${current} Also ${next[0]?.toLowerCase() ?? ''}${next.slice(1)}` : next
}

function getSetupRunnerCommandPlatformForLaunch(
  setup: CreateWorktreeResult['setup'],
  fallbackPlatform: 'windows' | 'posix'
): 'windows' | 'posix' {
  return getSetupRunnerCommandPlatformForPath(setup?.runnerScriptPath ?? '', fallbackPlatform)
}

/** Starts the startup and setup terminals; an automation's other terminals are left to the host. */
export async function startLocalCreateTerminals(
  { args, runtime, timing }: LocalWorktreeCreate,
  worktree: Worktree,
  { setup, defaultTabs }: Pick<PreparedLocalSetup, 'setup' | 'defaultTabs'>
): Promise<StagedStartupResult> {
  const stagedStartup = await timing.time('spawn_startup_terminal', () =>
    spawnLocalStartupAndSetupTerminals({
      launches: runtime.parts.launches,
      worktree,
      startup: args.startup,
      setup,
      defaultTabs,
      createdWithAgent: args.createdWithAgent,
      provisionedByHost: Boolean(args.automationProvenance),
      automationCreate: Boolean(args.automationProvenance),
      armWorktreeSetupRunner: (handle, worktreeId, completionToken) =>
        runtime.armWorktreeSetupRunner(handle, worktreeId, completionToken)
    })
  )
  if (args.automationProvenance && (setup || defaultTabs?.tabs.length)) {
    void runtime.parts.workspaceCreation.provisionManagedWorktreeTerminals(
      {
        worktreeSelector: `id:${worktree.id}`,
        worktreeId: worktree.id,
        worktreePath: worktree.path,
        ...(setup ? { setup } : {}),
        ...(defaultTabs ? { defaultTabs } : {}),
        hasStartupTerminal: false,
        setupCommandPlatform: getSetupRunnerCommandPlatformForLaunch(setup, 'posix'),
        surfaceOwner: false
      },
      worktree
    )
  }
  return stagedStartup
}

async function spawnLocalStartupAndSetupTerminals(args: {
  launches: Pick<TerminalLaunchesPart, 'createTerminal' | 'getSetupTerminalTitle'>
  worktree: Worktree
  startup: CreateWorktreeArgs['startup']
  setup: CreateWorktreeResult['setup']
  defaultTabs: CreateWorktreeResult['defaultTabs']
  createdWithAgent: CreateWorktreeArgs['createdWithAgent']
  /** True when an automation's terminals are provisioned in main (`provisionManagedWorktreeTerminals`). */
  provisionedByHost: boolean
  /** An automation's create is background work: its terminals never start a stopped WSL distro. */
  automationCreate: boolean
  armWorktreeSetupRunner: (handle: string, worktreeId: string, completionToken: string) => void
}): Promise<StagedStartupResult> {
  const { launches, worktree, startup, defaultTabs, createdWithAgent } = args
  const userAct = args.automationCreate ? {} : { wslUserAct: true as const }
  let { setup } = args
  const hasDefaultTabs = (defaultTabs?.tabs.length ?? 0) > 0
  // Why no launch-mode input: upstream retired `setupScriptLaunchMode` and stale profiles are
  // stripped on load. The fork's default was `new-tab` — the host spawns the Setup tab itself, so
  // the setting is gone but that behaviour stands (ledger § "Worktree create and removal").
  const canSpawnSetupWithoutStartup = setup !== undefined
  // Why `provisionedByHost && !startup`: with no startup command an automation's terminals (its
  // setup and default tabs) are provisioned in main, so spawning the setup terminal here too would
  // run the setup script twice — and the blank first shell below would activate a background
  // workspace. A create from the app window still stages setup itself.
  if (
    !launches ||
    (startup && hasDefaultTabs) ||
    (!startup && (args.provisionedByHost || !canSpawnSetupWithoutStartup))
  ) {
    return { didSpawnSetup: false }
  }

  let warning: string | undefined
  let startupTerminalHandle: string | null = null
  let startupTerminal: CreateWorktreeResult['startupTerminal']

  let sequencedStartup = startup
  let wrappedSetup: Parameters<typeof resolveObservedSetupLaunch>[2]
  if (startup && setup?.waitForAgentStartup === true) {
    const platform = getSetupRunnerCommandPlatformForLaunch(
      setup,
      process.platform === 'win32' ? 'windows' : 'posix'
    )
    const completionToken = randomUUID()
    const sequenced = createSequencedSetupAgentCommands({
      runnerScriptPath: setup.runnerScriptPath,
      startupCommand: startup.command,
      ...(isTuiAgent(createdWithAgent) ? { launchAgent: createdWithAgent } : {}),
      platform,
      shell: setup.shell,
      completionToken
    })
    sequencedStartup = {
      ...startup,
      command: sequenced.startupCommand,
      ...(sequenced.startupEnv ? { env: { ...startup.env, ...sequenced.startupEnv } } : {})
    }
    wrappedSetup = { command: sequenced.setupCommand, completionToken }
    setup = { ...setup, envVars: { ...setup.envVars, ...sequenced.setupEnv } }
  }

  try {
    if (startup && sequencedStartup) {
      // Why: only after `git worktree add` + metadata registration is the path safe for a runtime PTY to boot the agent while setup runs alongside.
      const terminal = await launches.createTerminal(
        `id:${worktree.id}`,
        {
          command: sequencedStartup.command,
          ...(setup ? { claudeAgentTeamsSourceCommand: startup.command } : {}),
          env: sequencedStartup.env,
          ...(sequencedStartup.launchConfig ? { launchConfig: sequencedStartup.launchConfig } : {}),
          ...(isTuiAgent(createdWithAgent) ? { launchAgent: createdWithAgent } : {}),
          ...(sequencedStartup.viewMode ? { viewMode: sequencedStartup.viewMode } : {}),
          startupCommandDelivery: sequencedStartup.startupCommandDelivery,
          telemetry: sequencedStartup.telemetry,
          // Why: the submitting renderer decides whether to open the workspace; activating here yanked users who moved on (#9944).
          surfaceOwner: false,
          ...userAct
        },
        worktree
      )
      startupTerminalHandle = terminal.handle
      startupTerminal = {
        spawned: true,
        surface: terminal.surface
      }
    } else if (setup && !hasDefaultTabs) {
      // Why: blank worktree creates normally seed this first shell in the renderer; spawning it here keeps setup status under host observation.
      // Why no creation evidence here: this shell is the blank create's first terminal, seeded
      // from the renderer side, so it is not attributed to a host worktree materialization.
      const terminal = await launches.createTerminal(`id:${worktree.id}`, {
        activate: true,
        ...userAct
      })
      startupTerminalHandle = terminal.handle
      startupTerminal = { spawned: true, surface: terminal.surface }
    }
  } catch (error) {
    const message = readableWslDistroHoldText(errorMessage(error))
    warning = `Failed to create the startup terminal for ${worktree.path}: ${message}`
    console.warn(`[worktree-create] ${warning}`)
    return { didSpawnSetup: false, warning }
  }

  let didSpawnSetup = false
  if (setup) {
    try {
      const launch = resolveObservedSetupLaunch(
        setup,
        getSetupRunnerCommandPlatformForLaunch(
          setup,
          process.platform === 'win32' ? 'windows' : 'posix'
        ),
        wrappedSetup
      )
      const setupTerminal = await launches.createTerminal(
        `id:${worktree.id}`,
        {
          title: launches.getSetupTerminalTitle(),
          command: launch.command,
          env: { ...setup.envVars, ...launch.env },
          activate: false,
          surfaceOwner: false,
          ...userAct
        },
        worktree
      )
      // fork-comment-ok: an observation failure must not make a spawned runner look like a failed spawn.
      didSpawnSetup = true
      if (setupTerminal.handle) {
        args.armWorktreeSetupRunner(setupTerminal.handle, worktree.id, launch.completionToken)
      }
    } catch (error) {
      const message = readableWslDistroHoldText(errorMessage(error))
      const nextWarning = `failed to create the setup terminal for ${worktree.path}: ${message}`
      warning = appendWorktreeCreateWarning(warning, nextWarning)
      console.warn(`[worktree-create] ${warning}`)
    }
  }

  return {
    ...(setup && !didSpawnSetup
      ? {
          activationSetup: {
            ...setup,
            ...(startupTerminalHandle && wrappedSetup ? { command: wrappedSetup.command } : {})
          }
        }
      : {}),
    ...(startupTerminal ? { startupTerminal } : {}),
    didSpawnSetup,
    ...(warning ? { warning } : {})
  }
}

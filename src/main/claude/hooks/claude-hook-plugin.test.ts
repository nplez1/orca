import { spawnSync } from 'node:child_process'
import type * as NodeOs from 'node:os'
import { describe, expect, it, vi } from 'vitest'
import { CLAUDE_MANAGED_HOOK_COMMAND_PATTERN } from '#shared/agent-hook-listener/providers/claude/claude-hook-plugin'
import { wrapWindowsDirectCmdHookCommand } from '../../agent-hooks/installation/commands/windows-direct-cmd-hook-command'

const { homedirMock } = vi.hoisted(() => ({ homedirMock: vi.fn<() => string>() }))

vi.mock('node:os', async () => {
  const actual = await vi.importActual<typeof NodeOs>('node:os')
  return { ...actual, homedir: homedirMock }
})
import { getRemoteManagedEventCommand, getWindowsManagedLifecycleHook } from './hook-settings'
import { getManagedStatusLineCommand } from './statusline-script'

// The pane's claude shell function greps settings.json text with this pattern so it never loads Orca's hooks twice.
const detects = (command: string): boolean =>
  new RegExp(CLAUDE_MANAGED_HOOK_COMMAND_PATTERN).test(
    JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command }] }] } }, null, 2)
  )

describe('CLAUDE_MANAGED_HOOK_COMMAND_PATTERN', () => {
  // Why shell out: the pattern's second consumer is `grep -qsE` in the bash/zsh `claude` wrapper, and
  // `grep -E` has no `(?:…)`. A JavaScript-only assertion passed while the wrapper silently read
  // "no Orca hooks" and loaded them twice, so the engine the shell uses is the one to test.
  it.skipIf(process.platform === 'win32')(
    'is an ERE that grep -E can run, and matches there too',
    () => {
      const command = '/home/u/.orca-np/agent-hooks/claude-hook.sh PostCompact'
      const matched = spawnSync('grep', ['-qsE', CLAUDE_MANAGED_HOOK_COMMAND_PATTERN, '-'], {
        input: command
      })
      expect(matched.status).toBe(0)
      const missed = spawnSync('grep', ['-qsE', CLAUDE_MANAGED_HOOK_COMMAND_PATTERN, '-'], {
        input: '/home/u/not-orca/agent-hooks/claude-hook.sh'
      })
      expect(missed.status).toBe(1)
    }
  )

  it('recognizes every command form Orca writes for Claude', () => {
    const posix = '/home/u/.orca-np/agent-hooks/claude-hook.sh'
    const nativeExe = 'C:\\Users\\u\\.orca-np\\agent-hooks\\orca-agent-hook.exe'
    const encoded = getWindowsManagedLifecycleHook(
      'C:\\Users\\Zoë & Co\\.orca-np\\agent-hooks\\claude-hook.cmd'
    ).command

    expect(encoded).toMatch(/^\S+powershell\.exe -NoProfile -EncodedCommand \S+$/)
    expect(detects(encoded)).toBe(true)
    expect(detects(getRemoteManagedEventCommand('Stop', posix))).toBe(true)
    expect(detects(getRemoteManagedEventCommand('PostCompact', posix))).toBe(true)
    expect(
      detects(
        getWindowsManagedLifecycleHook('C:\\Users\\u\\.orca-np\\agent-hooks\\claude-hook.cmd')
          .command
      )
    ).toBe(true)
    expect(detects(`${wrapWindowsDirectCmdHookCommand(nativeExe)} claude`)).toBe(true)
    expect(detects(nativeExe)).toBe(true)
    expect(detects('C:\\Users\\u\\.orca-np\\agent-hooks\\claude-hook.cmd')).toBe(true)
  })

  // Tools that drop only the `hooks` key leave Orca's statusLine behind (#16771).
  it("does not take Orca's statusLine for a hook", () => {
    expect(
      detects(getManagedStatusLineCommand('/home/u/.orca-np/agent-hooks/claude-statusline.sh'))
    ).toBe(false)
    expect(detects('C:/Users/u/.orca-np/agent-hooks/claude-statusline.cmd')).toBe(false)
  })

  it("leaves a user's own hooks alone", () => {
    expect(detects('/usr/local/bin/notify.sh --stop')).toBe(false)
    expect(detects('powershell.exe -NoProfile -EncodedCommand SQBuAHYAbwBrAGUA')).toBe(false)
  })
})

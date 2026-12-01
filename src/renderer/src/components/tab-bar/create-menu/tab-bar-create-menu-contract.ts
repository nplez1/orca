import type { NewTabAgentMenuModel } from '../../agent/launch-menu/new-tab-agent-menu-model'
import type { AgentPickerEntry } from '../../../../../shared/agent-launch/picker/agent-launch-picker'
import type { AgentPickerInventorySource } from '../../agent/agent-picker-inventory-source'
import type { TabAgentLaunchOption } from '../create-entry/tab-agent-launch-options'
import type { useTabAgentMenuLaunch } from '../../agent/launch-menu/AgentMenuItems'
import type { TabCreateMenuOption } from './tab-create-menu-options'
import type { WindowsShellMenuEntry } from './tab-bar-windows-shell-options'
import type { TuiAgent } from '../../../../../shared/agent-launch/catalog/tui-agent'

export type TabBarCreateMenuController = {
  agentMenu: NewTabAgentMenuModel
  /** Read through `useAgentPickerInventoryEntries` in the component that renders the entries. */
  agentPickerInventory: AgentPickerInventorySource
  selectPickerAgent: (agent: AgentPickerEntry['agent']) => void
  launchAgentRow: ReturnType<typeof useTabAgentMenuLaunch>
  newTabMenuOpen: boolean
  setNewTabMenuOpen: (open: boolean) => void
  setCreateMenuQuery: (query: string) => void
  createMenuOptions: TabCreateMenuOption[]
  windowsShellEntries: WindowsShellMenuEntry[] | undefined
  handleSelectCreateMenuOption: (option: TabCreateMenuOption) => void
  launchAgentFromNewTabEntry: (option: TabAgentLaunchOption) => boolean | Promise<boolean>
  /** fork-only: the split new-tab button's primary half launches the default agent. */
  launchDefaultAgentFromSplitButton: (agent: TuiAgent) => void
  runPendingNewTabMenuFocusAfterClose: () => void
  clearPendingNewTabMenuFocusOnUnmount: (node: HTMLDivElement | null) => void
  queueNewActiveTerminalFocusAfterNewTabMenuClose: () => void
  queueTerminalTabFocusAfterNewTabMenuClose: (tabId: string) => void
  queueFocusAfterNewTabMenuClose: (focus: () => void) => void
  showStaticCreateMenuItems: boolean
}

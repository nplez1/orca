// @vitest-environment happy-dom

/**
 * The live card is drawn by `default-workspace-card.json`, not by the legacy header, so a host
 * affordance that exists only in `surface/worktree-card-header.tsx` never reaches the user: the
 * card silently loses it. These assertions read the surface that actually renders.
 */
import type * as StoreModule from '@/store'
import React, { type ReactNode } from 'react'

import { act, cleanup, render, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { Repo } from '../../../../../../shared/repository/repo-types'
import type { Worktree } from '../../../../../../shared/worktree/types'
import { DEFAULT_WORKTREE_CARD_PROPERTIES } from '../../../../../../shared/worktree/row-display/card-properties'
import type { BranchGroupMember } from '../../../../../../shared/sidebar-list/row-types'
import type { ExecutionHostId } from '../../../../../../shared/execution-host/execution-host'
import WorktreeCard from '../surface/WorktreeCard'
import type { EphemeralVmRuntimeLease } from '@/hooks/useEphemeralVmRuntimes'
import { resolveEphemeralVmRuntimeLease } from '@/hooks/useEphemeralVmRuntimes'
import type { EphemeralVmRuntimeRecord } from '../../../../../../shared/remote-runtime/ephemeral-vm-store/ephemeral-vm-runtimes'

type Mocks = {
  state: Record<string, unknown>
  cacheStartedAt: number | null
  deleteModifier: boolean
  lease: EphemeralVmRuntimeLease | null
}
const mocks = vi.hoisted((): Mocks => ({
  state: {},
  cacheStartedAt: null,
  deleteModifier: false,
  lease: null
}))

vi.mock('@/store', async () => {
  const { useAppStore: realStore } = await vi.importActual<typeof StoreModule>('@/store')
  const getState = () => ({ ...realStore.getInitialState(), ...mocks.state })
  return {
    useAppStore: Object.assign((selector: (state: unknown) => unknown) => selector(getState()), {
      getInitialState: getState,
      getState,
      subscribe: () => () => {}
    })
  }
})
vi.mock('@/components/ui/hover-card', () => ({
  HoverCard: ({ children }: { children: ReactNode }) => <div data-hover-card="">{children}</div>,
  HoverCardContent: ({ children }: { children: ReactNode }) => (
    <div data-hover-card-content="">{children}</div>
  ),
  HoverCardTrigger: ({ children }: { children: ReactNode }) => <>{children}</>
}))
vi.mock('@/components/ui/tooltip', () => ({
  Tooltip: ({ children }: { children: ReactNode }) => <>{children}</>,
  TooltipContent: ({ children }: { children: ReactNode }) => (
    <span data-tooltip="">{children}</span>
  ),
  TooltipTrigger: ({ children }: { children: ReactNode }) => <>{children}</>
}))
vi.mock('../activity/use-worktree-activity-status', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useWorktreeActivityStatus: () => 'active'
}))
vi.mock('@/lib/workspace/sleep/use-worktree-sleep-state', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useIsSleepingWorktree: () => false,
  // The status slot reads the selector through one shallow subscription, not the hook.
  selectIsSleepingWorktree: () => false
}))
vi.mock('../activity/CacheTimer', () => ({
  default: () => null,
  usePromptCacheCountdownStartedAt: () => mocks.cacheStartedAt
}))
vi.mock('../activity/WorktreeCardAgents', () => ({
  default: () => <div data-worktree-agents="" />
}))
vi.mock('../identity/WorktreeLineageToggle', () => ({
  WorktreeLineageToggle: () => null
}))
vi.mock(
  '../../workspace-actions/deletion/workspace-delete-quick-action',
  async (importOriginal) => ({
    ...(await importOriginal<Record<string, unknown>>()),
    useWorkspaceDeleteModifierPressed: () => mocks.deleteModifier
  })
)
// Why: the card's host affordances are the subject; the context menu is not, and it needs the whole store.
vi.mock('../../workspace-actions/context-menu/WorktreeContextMenu', () => ({
  default: ({ children }: { children: ReactNode }) => <>{children}</>
}))
vi.mock('../../worktree-card-ephemeral-lease', () => ({
  useWorktreeCardEphemeralLease: () => mocks.lease
}))

const LOCAL: ExecutionHostId = 'local'
const REMOTE: ExecutionHostId = 'ssh:gpu-vm'
const GROUP_KEY = 'project:p1\u0000feature/host-picker'

const repo: Repo = {
  id: 'repo-1',
  path: '/repo',
  displayName: 'orca',
  badgeColor: '#999999',
  addedAt: 1
}

function makeWorktree(overrides: Partial<Worktree> = {}): Worktree {
  return {
    id: 'repo-1::/repo/worktrees/feature',
    repoId: 'repo-1',
    path: '/repo/worktrees/feature',
    displayName: 'Host picker',
    branch: 'refs/heads/feature/host-picker',
    head: 'abc123',
    isBare: false,
    isMainWorktree: false,
    comment: '',
    linkedIssue: null,
    linkedPR: null,
    linkedLinearIssue: null,
    isArchived: false,
    isUnread: false,
    isPinned: false,
    sortOrder: 0,
    lastActivityAt: 1,
    ...overrides
  }
}

const NOW_MS = Date.parse('2026-10-13T00:00:00Z')
const HOUR_MS = 60 * 60 * 1000

/** A live lease with three hours left, so the badge's own label is the assertion. */
function leaseWithThreeHoursLeft(): EphemeralVmRuntimeLease {
  const record: EphemeralVmRuntimeRecord = {
    id: 'runtime-1',
    recipeId: 'recipe-1',
    status: 'running',
    cleanupStatus: 'not_started',
    createdAt: NOW_MS,
    updatedAt: NOW_MS,
    recipeResult: {
      schemaVersion: 1,
      pairingCode: 'pair-1',
      projectRoot: '/repo',
      userData: { releaseAt: new Date(NOW_MS + 3 * HOUR_MS).toISOString() }
    }
  }
  const lease = resolveEphemeralVmRuntimeLease(record, NOW_MS)
  if (!lease) {
    throw new Error('fixture lease did not resolve')
  }
  return lease
}

const lease = leaseWithThreeHoursLeft()

const members: BranchGroupMember[] = [
  { worktree: makeWorktree(), repo, hostId: LOCAL, hostLabel: 'Local Mac' },
  {
    worktree: makeWorktree({ id: 'repo-1::/home/alice/feature', hostId: REMOTE }),
    repo,
    hostId: REMOTE,
    hostLabel: 'GPU VM'
  }
]

function stateFor(settings: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    agentActivityDisplayMode: 'full',
    deleteStateByWorktreeId: {},
    gitConflictOperationByWorktree: {},
    hostedReviewCache: {},
    issueCache: {},
    linearIssueCache: {},
    prCache: {},
    repos: [repo],
    projectGroups: [],
    remoteBranchConflictByWorktreeId: {},
    runtimeEnvironments: [],
    settings: { compactWorktreeCards: false, ...settings },
    sshConnectionStates: new Map(),
    removedSshTargetLabels: new Map(),
    runtimeStatusByEnvironmentId: new Map(),
    sshTargetLabels: new Map(),
    tabsByWorktree: {},
    workspacePortScan: null,
    worktreeCardProperties: [...DEFAULT_WORKTREE_CARD_PROPERTIES]
  }
}

function renderCard(overrides: Partial<React.ComponentProps<typeof WorktreeCard>> = {}): {
  container: HTMLElement
} {
  const { container } = render(
    <WorktreeCard worktree={makeWorktree()} repo={repo} isActive={false} {...overrides} />
  )
  return { container }
}

function hostSelectLabel(container: HTMLElement): string | null {
  return container.querySelector('[data-branch-host-select]')?.textContent ?? null
}

beforeEach(() => {
  mocks.state = stateFor()
  mocks.cacheStartedAt = null
  mocks.deleteModifier = false
  mocks.lease = null
})
afterEach(cleanup)

describe('the live workspace card and its host', () => {
  it('names the host a same-branch card stands in for', () => {
    // A merged row carries no host context label of its own: the card names its host here instead.
    const { container } = renderCard({
      branchGroup: members,
      selectedBranchHostId: REMOTE,
      branchGroupKey: GROUP_KEY
    })

    expect(container.querySelector('[data-branch-host-select]')).not.toBeNull()
    expect(hostSelectLabel(container)).toContain('GPU VM')
  })

  it('draws the switcher in the row under the name, where the host chip sits', () => {
    // Why: the switcher stands in for that chip, so it must travel with the chip's row.
    mocks.state = stateFor({ experimentalNewWorktreeCardStyle: true })
    const { container } = renderCard({
      branchGroup: members,
      selectedBranchHostId: REMOTE,
      branchGroupKey: GROUP_KEY
    })

    const metaRow = container.querySelector('[data-worktree-card-meta-row]')
    expect(metaRow).not.toBeNull()
    expect(metaRow?.querySelector('[data-branch-host-select]')).not.toBeNull()
  })

  it('takes the chip’s title-row slot when the details row is off', () => {
    // With the row off the chip does not get one either: both ride the name row.
    mocks.state = stateFor({
      experimentalNewWorktreeCardStyle: true,
      worktreeCardDetailsRow: false
    })
    const { container } = renderCard({
      branchGroup: members,
      selectedBranchHostId: LOCAL,
      branchGroupKey: GROUP_KEY
    })

    expect(container.querySelector('[data-worktree-card-meta-row]')).toBeNull()
    // One level past the row that also carries the action cluster: this is the name's own group.
    const nameGroup = container.querySelector('[data-worktree-card-hover-trigger]')
      ?.firstElementChild?.firstElementChild
    expect(nameGroup).not.toBeNull()
    expect(nameGroup?.querySelector('[data-branch-host-select]')).not.toBeNull()
    expect(hostSelectLabel(container)).toContain('Local Mac')
  })

  it('offers every host the branch is checked out on', () => {
    const onSelectBranchHost = vi.fn()
    const { container } = renderCard({
      branchGroup: members,
      selectedBranchHostId: LOCAL,
      branchGroupKey: GROUP_KEY,
      onSelectBranchHost
    })

    act(() => {
      container
        .querySelector('[data-branch-host-select]')
        ?.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }))
    })

    // Radix portals the menu into the body, outside the card's container.
    const options = [...document.body.querySelectorAll('[role="menuitemradio"]')]
    expect(options.map((option) => option.textContent)).toEqual(['Local Mac', 'GPU VM'])

    act(() => {
      options[1]?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    expect(onSelectBranchHost).toHaveBeenCalledWith(GROUP_KEY, REMOTE)
  })

  it('keeps the ephemeral host lease on a classic card', () => {
    mocks.lease = lease
    const { container } = renderCard()

    expect(container.textContent).toContain('Exp 3h')
  })

  it('draws a classic card’s details once, in the meta row, beside the lease', () => {
    mocks.lease = lease
    const { container } = renderCard({ worktree: makeWorktree({ comment: 'needs review' }) })

    // Classic keeps details in the meta row; the title row exists only for the lease.
    expect(within(container).queryAllByText('Workspace notes')).toHaveLength(1)
    expect(container.textContent).toContain('Exp 3h')
  })

  it('draws a compact card’s details once, in the title row, beside the lease', () => {
    mocks.lease = lease
    mocks.state = stateFor({ compactWorktreeCards: true })
    const { container } = renderCard({ worktree: makeWorktree({ comment: 'needs review' }) })

    // Compact drops the meta row, so the lease's row is where the details belong.
    expect(within(container).queryAllByText('Workspace notes')).toHaveLength(1)
    expect(container.textContent).toContain('Exp 3h')
  })

  it('keeps the ephemeral host lease and the switcher on a grouped card', () => {
    mocks.lease = lease
    const { container } = renderCard({
      branchGroup: members,
      selectedBranchHostId: LOCAL,
      branchGroupKey: GROUP_KEY
    })

    expect(container.textContent).toContain('Exp 3h')
    expect(hostSelectLabel(container)).toContain('Local Mac')
  })
})

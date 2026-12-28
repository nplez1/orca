import type { RuntimeStore } from '../runtime-store-contract'
import type { GlobalSettings } from '#shared/settings/global-settings-types'
import type { Repo } from '#shared/repository/repo-types'
import type { WorktreeMeta } from '#shared/worktree/meta-types'
import type { Project } from '#shared/project/project-types'
import type { ProjectGroup } from '#shared/project/groups/project-group-types'
import type { FolderWorkspace } from '#shared/folder-workspaces/folder-workspace-types'
import { withInMemorySessions, type SessionStoreFake } from './in-memory-session-store-fixture'
import { unstubbed } from './store-fake-members'

type RuntimeSettings = ReturnType<RuntimeStore['getSettings']>

export type PartialRuntimeStore = Partial<Omit<RuntimeStore, 'getSettings' | 'parts'>> & {
  parts?: SessionStoreFake['parts']
  // Any persisted setting may be stubbed: the store returns all of them, not just the runtime's.
  getSettings?: () => Partial<RuntimeSettings> &
    Partial<Omit<GlobalSettings, keyof RuntimeSettings>>
}

/** A runtime store fake: sessions live in memory; any other unstubbed write or project-catalog call throws. */
export function partialRuntimeStore(overrides: PartialRuntimeStore = {}): RuntimeStore {
  const { getSettings, ...members } = overrides
  return withInMemorySessions({
    getRepos: () => [],
    getRepo: () => undefined,
    getAllWorktreeMeta: () => ({}),
    getWorktreeMeta: () => undefined,
    getGitHubCache: () => ({ pr: {}, issue: {} }),
    addRepo: unstubbed('addRepo'),
    updateRepo: unstubbed('updateRepo'),
    addRetiredWorktreeName: unstubbed('addRetiredWorktreeName'),
    setWorktreeMeta: unstubbed('setWorktreeMeta'),
    setWorktreeMetaBatch: unstubbed('setWorktreeMetaBatch'),
    removeWorktreeMeta: unstubbed('removeWorktreeMeta'),
    getProjects: unstubbed('getProjects'),
    updateProject: unstubbed('updateProject'),
    getProjectHostSetups: unstubbed('getProjectHostSetups'),
    createProjectHostSetup: unstubbed('createProjectHostSetup'),
    updateProjectHostSetup: unstubbed('updateProjectHostSetup'),
    deleteProjectHostSetup: unstubbed('deleteProjectHostSetup'),
    getProjectGroups: unstubbed('getProjectGroups'),
    getProjectGroup: unstubbed('getProjectGroup'),
    createProjectGroup: unstubbed('createProjectGroup'),
    updateProjectGroup: unstubbed('updateProjectGroup'),
    updateProjectGroups: unstubbed('updateProjectGroups'),
    setProjectGroupParents: unstubbed('setProjectGroupParents'),
    deleteProjectGroup: unstubbed('deleteProjectGroup'),
    moveProjectToGroup: unstubbed('moveProjectToGroup'),
    createFolderWorkspace: unstubbed('createFolderWorkspace'),
    updateFolderWorkspace: unstubbed('updateFolderWorkspace'),
    removeFolderWorkspace: unstubbed('removeFolderWorkspace'),
    removeProjectForHost: unstubbed('removeProjectForHost'),
    reorderRepos: unstubbed('reorderRepos'),
    mergeRetiredWorktreeNames: unstubbed('mergeRetiredWorktreeNames'),
    getRetiredWorktreeNameRegistry: unstubbed('getRetiredWorktreeNameRegistry'),
    getRetiredWorktreeNameRegistryForNamespace: unstubbed(
      'getRetiredWorktreeNameRegistryForNamespace'
    ),
    pruneSessionlessMissingLocalWorktreeMetadataForRepo: unstubbed(
      'pruneSessionlessMissingLocalWorktreeMetadataForRepo'
    ),
    getProfileStorageDirectory: () => '',
    removeUnhostedWorktreeMeta: unstubbed('removeUnhostedWorktreeMeta'),
    adoptWorktreeIdentity: unstubbed('adoptWorktreeIdentity'),
    setWorktreeLineage: unstubbed('setWorktreeLineage'),
    removeWorktreeLineage: unstubbed('removeWorktreeLineage'),
    setWorkspaceLineage: unstubbed('setWorkspaceLineage'),
    removeWorkspaceLineage: unstubbed('removeWorkspaceLineage'),
    setFolderParentLineage: unstubbed('setFolderParentLineage'),
    setCrossStoreWorkspaceLineage: unstubbed('setCrossStoreWorkspaceLineage'),
    removeCrossStoreWorkspaceLineage: unstubbed('removeCrossStoreWorkspaceLineage'),
    setGitHubCache: unstubbed('setGitHubCache'),
    onGitHubCacheWritten: unstubbed('onGitHubCacheWritten'),
    onWorktreeMetaWritten: unstubbed('onWorktreeMetaWritten'),
    listAutomationsForScope: unstubbed('listAutomationsForScope'),
    assertAutomationOwnerFence: unstubbed('assertAutomationOwnerFence'),
    automationOwnerPrecondition: unstubbed('automationOwnerPrecondition'),
    automationChangeSelector: unstubbed('automationChangeSelector'),
    getAutomationRunsSnapshot: unstubbed('getAutomationRunsSnapshot'),
    listAutomationRunsByAutomation: unstubbed('listAutomationRunsByAutomation'),
    listAutomationRunsPage: unstubbed('listAutomationRunsPage'),
    createAutomation: unstubbed('createAutomation'),
    updateAutomation: unstubbed('updateAutomation'),
    updateAutomations: unstubbed('updateAutomations'),
    deleteAutomation: unstubbed('deleteAutomation'),
    saveBot: unstubbed('saveBot'),
    removeBot: unstubbed('removeBot'),
    saveBotOfferDraft: unstubbed('saveBotOfferDraft'),
    ...members,
    getSettings: () => ({
      workspaceDir: '',
      nestWorkspaces: false,
      refreshLocalBaseRefOnWorktreeCreate: false,
      branchPrefix: 'none',
      branchPrefixCustom: '',
      ...getSettings?.()
    })
  })
}

/** A persisted repo row as the store returns it. */
export function storeRepo(fields: Partial<Repo> & Pick<Repo, 'id' | 'path'>): Repo {
  return { displayName: fields.id, badgeColor: '#737373', addedAt: 0, ...fields }
}

/** A persisted worktree meta row as the store returns it. */
export function storeWorktreeMeta(overrides: Partial<WorktreeMeta> = {}): WorktreeMeta {
  return {
    displayName: '',
    comment: '',
    linkedIssue: null,
    linkedPR: null,
    linkedLinearIssue: null,
    isArchived: false,
    isUnread: false,
    isPinned: false,
    sortOrder: 0,
    lastActivityAt: 0,
    ...overrides
  }
}

/** A persisted project row as the store returns it. */
export function storeProject(fields: Partial<Project> & Pick<Project, 'id'>): Project {
  return {
    displayName: fields.id,
    badgeColor: '#737373',
    sourceRepoIds: [],
    createdAt: 0,
    updatedAt: 0,
    ...fields
  }
}

/** A persisted project group row as the store returns it. */
export function storeProjectGroup(
  fields: Partial<ProjectGroup> & Pick<ProjectGroup, 'id'>
): ProjectGroup {
  return {
    name: fields.id,
    parentPath: null,
    parentGroupId: null,
    createdFrom: 'manual',
    tabOrder: 0,
    isCollapsed: false,
    color: null,
    createdAt: 0,
    updatedAt: 0,
    ...fields
  }
}

/** A persisted folder workspace row as the store returns it. */
export function storeFolderWorkspace(
  fields: Partial<FolderWorkspace> & Pick<FolderWorkspace, 'id' | 'projectGroupId' | 'folderPath'>
): FolderWorkspace {
  return {
    name: fields.id,
    linkedTask: null,
    comment: '',
    isArchived: false,
    isUnread: false,
    isPinned: false,
    sortOrder: 0,
    lastActivityAt: 0,
    createdAt: 0,
    updatedAt: 0,
    ...fields
  }
}

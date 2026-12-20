import { expect, it } from 'vitest'
import {
  toRuntimeExecutionHostId,
  toSshExecutionHostId
} from '../../../../../shared/execution-host/execution-host'
import type { ExecutionHostRegistryEntry } from '../../../../../shared/execution-host/execution-host-registry-entry'
import {
  PROJECT_FOLDER_LINK_RUNTIME_CAPABILITY,
  PROJECT_HOST_SETUP_RUNTIME_CAPABILITY,
  WORKSPACE_RUN_CONTEXT_RUNTIME_CAPABILITY
} from '../../../../../shared/remote-runtime/protocol/worktree-runtime-capabilities'
import type { Repo } from '../../../../../shared/repository/repo-types'
import { buildProjectHostSetupOptions } from './project-host-setup-options'

const projectId = 'repo:folder-project'
const folderRepo = {
  id: 'repo-folder',
  path: '/tmp/folder',
  displayName: 'Folder',
  badgeColor: '#000000',
  addedAt: 0,
  kind: 'folder',
  linkedFolderProjectId: projectId
} satisfies Repo

it('offers folder-link setup on an available runtime host', () => {
  const host = {
    id: toRuntimeExecutionHostId('dev'),
    kind: 'runtime',
    label: 'Dev',
    detail: 'VM',
    health: 'available',
    capabilities: [
      PROJECT_HOST_SETUP_RUNTIME_CAPABILITY,
      PROJECT_FOLDER_LINK_RUNTIME_CAPABILITY,
      WORKSPACE_RUN_CONTEXT_RUNTIME_CAPABILITY
    ]
  } satisfies ExecutionHostRegistryEntry
  const [option] = buildProjectHostSetupOptions({
    projectId,
    projectHostSetups: [],
    eligibleRepos: [folderRepo],
    hosts: [host],
    selectedSetup: null
  })
  expect(option).toMatchObject({
    kind: 'needs-setup',
    hostId: host.id,
    folderLink: true,
    canSetLocation: true
  })
  expect(option.detail).not.toBe('Add a remote to this project first')
})

it('refuses folder-link setup on an SSH host with the server message', () => {
  const host = {
    id: toSshExecutionHostId('prod'),
    kind: 'ssh',
    label: 'Prod',
    detail: 'SSH host',
    health: 'available'
  } satisfies ExecutionHostRegistryEntry
  const [option] = buildProjectHostSetupOptions({
    projectId,
    projectHostSetups: [],
    eligibleRepos: [folderRepo],
    hosts: [host],
    selectedSetup: null
  })
  expect(option).toMatchObject({
    kind: 'needs-setup',
    hostId: host.id,
    folderLink: true,
    canSetLocation: false,
    detail: 'Set this project up from a Remote Orca Server on that host'
  })
})

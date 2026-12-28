/* eslint-disable max-lines -- Why: upstream WSL distro gating plus the fork's GitHub App credential commands. */
import type { GhAccountBinding } from '../../../../shared/github/accounts/account-binding'
import {
  isAppGhAccountBinding,
  normalizeGhAccountBinding
} from '../../../../shared/github/accounts/account-binding'
import type { GitHubRepositoryIdentity as GitHubOwnerRepo } from '../../../../shared/github/repositories/repository-identity'
import type { GithubAppGitCredentialResult } from '../../../../shared/rpc-contract/github/github-app-params'
import {
  GITHUB_APP_BOT_SUFFIX,
  githubAppBotLogin,
  githubRepoFullNameFromCredentialPath,
  githubRepoFullNameFromRemoteKey,
  githubRepoOwner
} from '../../../../shared/github/app/github-app-identity'
import { gitRemoteIdentityKeys } from '../../../../shared/git/remotes/git-remote-identity'
import { githubAppBoundToken } from '../../../github/app/github-app-bound-token'
import { appCredentialForRepo } from '../../../github/app/github-app-credential-for-repo'
import { readGithubAppCredentials } from '../../../github/app/github-app-credentials'
import { getMainHttpClient } from '../../../network/http-client'
import type {
  ListWorkItemsBatchResult,
  ListWorkItemsResult
} from '../../../../shared/github/work-items/work-item-types'
import type { IssueSourcePreference, Repo } from '../../../../shared/repository/repo-types'
import type { LocalProjectGhExecOptions } from '../../../workspaces/execution-host/project-runtime-git-options'
import { countWorkItems } from '../../../github/client/list/count-work-items'
import { getWorkItem, getWorkItemByOwnerRepo } from '../../../github/client/fetch/get-work-item'
import { listAssignableUsers, listLabels } from '../../../github/issues/issue-field-options'
import { resolveIssueGitHubApiRepositorySource } from '../../../github/repositories/github-api-repository'
import { listIssues } from '../../../github/issues/issues'
import { listWorkItemQueries, listWorkItems } from '../../../github/client/list/list-work-items'
import type { MainWorkItem } from '../../../github/client/map/work-item-field-coercion'
import {
  listGhAccountBindingInventory,
  validateGhAccountBinding
} from '../../../github/accounts/gh-account-binding-inventory'
import { getRateLimit } from '../../../github/api/rate-limit'
import { resolveGhAccountRequiredHost } from '../../../github/accounts/account-binding-required-host'
import { getWorkItemDetails } from '../../../github/work-items/work-item-details'
import { getRepoRoutingConnectionId } from '../../../../shared/execution-host/execution-host'
import type { RuntimeRepoSelector } from '../../workspaces/catalog/runtime-repo-selector'
import { assertWslUncPathRunning } from '../../../wsl/filesystem/wsl-unc-access-gate'
import { readGitHubRepoPathUnlessWslStopped } from '../../../github/repositories/github-repo-routing'

type LocalGitArgs = [] | [LocalProjectGhExecOptions]

type RuntimeGitHubRepositoryQueryCommandsDeps = {
  resolveRepo: (selector: RuntimeRepoSelector) => Promise<Repo>
  getLocalGitArgs: (repo: Repo) => LocalGitArgs
}

export class RuntimeGitHubRepositoryQueryCommands {
  constructor(private readonly deps: RuntimeGitHubRepositoryQueryCommandsDeps) {}

  async listRepoWorkItems(
    repoSelector: string,
    limit?: number,
    query?: string,
    page?: number,
    noCache?: boolean,
    /** A client's Tasks Refresh, search or single-repo open; anything else is passive. */
    options: { wakeWslDistro?: boolean } = {}
  ): Promise<ListWorkItemsResult<MainWorkItem>> {
    const repo = await this.deps.resolveRepo(repoSelector)
    const localGitArgs = this.deps.getLocalGitArgs(repo)
    return readGitHubRepoPathUnlessWslStopped(
      repo.path,
      localGitArgs[0]?.wslDistro,
      () =>
        listWorkItems(
          repo.path,
          limit,
          query,
          page,
          repo.issueSourcePreference,
          getRepoRoutingConnectionId(repo),
          noCache,
          ...localGitArgs
        ),
      { wake: options.wakeWslDistro === true }
    )
  }

  async listRepoWorkItemsBatch(
    repoSelector: string,
    queries: string[],
    limit?: number,
    page?: number,
    noCache?: boolean,
    /** A client's Tasks Refresh, search or single-repo open; anything else is passive. */
    options: { wakeWslDistro?: boolean } = {}
  ): Promise<ListWorkItemsBatchResult<MainWorkItem>> {
    const repo = await this.deps.resolveRepo(repoSelector)
    const localGitArgs = this.deps.getLocalGitArgs(repo)
    return readGitHubRepoPathUnlessWslStopped(
      repo.path,
      localGitArgs[0]?.wslDistro,
      () =>
        listWorkItemQueries(
          repo.path,
          queries,
          limit,
          page,
          repo.issueSourcePreference,
          getRepoRoutingConnectionId(repo),
          noCache,
          ...localGitArgs
        ),
      { wake: options.wakeWslDistro === true }
    )
  }

  async listRepoIssues(
    repoSelector: string,
    limit?: number
  ): Promise<Awaited<ReturnType<typeof listIssues>>['items']> {
    const repo = await this.deps.resolveRepo(repoSelector)
    const localGitArgs = this.deps.getLocalGitArgs(repo)
    // No client marks this a user act, so it never starts a stopped WSL distro.
    const result = await readGitHubRepoPathUnlessWslStopped(
      repo.path,
      localGitArgs[0]?.wslDistro,
      () =>
        listIssues(
          repo.path,
          limit,
          repo.issueSourcePreference,
          getRepoRoutingConnectionId(repo),
          ...localGitArgs
        ),
      { retryStartsIt: false }
    )
    return result.items
  }

  async getRepoWorkItem(
    repoSelector: string,
    number: number,
    type?: 'issue' | 'pr'
  ): Promise<Awaited<ReturnType<typeof getWorkItem>>> {
    const repo = await this.deps.resolveRepo(repoSelector)
    return getWorkItem(
      repo.path,
      number,
      type,
      getRepoRoutingConnectionId(repo),
      this.deps.getLocalGitArgs(repo)[0] ?? {},
      repo.issueSourcePreference,
      { rejectOnFailure: true }
    )
  }

  async getRepoWorkItemByOwnerRepo(
    repoSelector: string,
    ownerRepo: { owner: string; repo: string; host?: string },
    number: number,
    type: 'issue' | 'pr',
    options: { preview?: boolean; speculative?: boolean; omitMergeSettings?: boolean } = {}
  ): Promise<Awaited<ReturnType<typeof getWorkItemByOwnerRepo>>> {
    const repo = await this.deps.resolveRepo(repoSelector)
    return getWorkItemByOwnerRepo(
      repo.path,
      ownerRepo,
      number,
      type,
      getRepoRoutingConnectionId(repo),
      this.deps.getLocalGitArgs(repo)[0],
      options
    )
  }

  async getRepoWorkItemDetails(
    repoSelector: string,
    number: number,
    type?: 'issue' | 'pr',
    ownerRepo?: GitHubOwnerRepo,
    canonical?: boolean,
    expectedGhAccount?: GhAccountBinding | null
  ): Promise<Awaited<ReturnType<typeof getWorkItemDetails>>> {
    const repo = await this.deps.resolveRepo(repoSelector)
    const args = [
      repo.path,
      number,
      type,
      getRepoRoutingConnectionId(repo),
      this.deps.getLocalGitArgs(repo)[0] ?? {},
      repo.issueSourcePreference,
      ownerRepo,
      canonical === true
    ] as const
    return expectedGhAccount === undefined
      ? getWorkItemDetails(...args)
      : getWorkItemDetails(...args, expectedGhAccount)
  }

  /** The GitHub repo the project's issues live in, by its issue source setting; null when unknown. */
  async getRepoIssueSource(
    repoSelector: RuntimeRepoSelector,
    preference?: IssueSourcePreference
  ): Promise<GitHubOwnerRepo | null> {
    const repo = await this.deps.resolveRepo(repoSelector)
    const options = { ...this.deps.getLocalGitArgs(repo)[0], admissionTier: 'background' as const }
    await assertWslUncPathRunning(repo.path, options.wslDistro)
    const { source } = await resolveIssueGitHubApiRepositorySource(
      repo.path,
      preference ?? repo.issueSourcePreference,
      getRepoRoutingConnectionId(repo),
      options,
      { requireVerifiedProbe: true }
    )
    return source
  }

  async countRepoWorkItems(
    repoSelector: string,
    query?: string,
    options: { wakeWslDistro?: boolean } = {}
  ): Promise<number> {
    const repo = await this.deps.resolveRepo(repoSelector)
    const localGitArgs = this.deps.getLocalGitArgs(repo)
    return readGitHubRepoPathUnlessWslStopped(
      repo.path,
      localGitArgs[0]?.wslDistro,
      () =>
        countWorkItems(
          repo.path,
          query,
          repo.issueSourcePreference,
          getRepoRoutingConnectionId(repo),
          ...localGitArgs
        ),
      { wake: options.wakeWslDistro === true }
    )
  }

  async listRepoLabels(
    repoSelector: string,
    ownerRepo?: GitHubOwnerRepo,
    expectedGhAccount?: GhAccountBinding | null,
    includeColors?: boolean
  ): Promise<Awaited<ReturnType<typeof listLabels>>> {
    const repo = await this.deps.resolveRepo(repoSelector)
    return listLabels(
      repo.path,
      repo.issueSourcePreference,
      getRepoRoutingConnectionId(repo),
      this.deps.getLocalGitArgs(repo)[0] ?? {},
      ownerRepo,
      expectedGhAccount,
      includeColors === true
    )
  }

  async listRepoAssignableUsers(
    repoSelector: string,
    ownerRepo?: GitHubOwnerRepo,
    expectedGhAccount?: GhAccountBinding | null
  ): Promise<Awaited<ReturnType<typeof listAssignableUsers>>> {
    const repo = await this.deps.resolveRepo(repoSelector)
    if (expectedGhAccount !== undefined) {
      return listAssignableUsers(
        repo.path,
        repo.issueSourcePreference,
        getRepoRoutingConnectionId(repo),
        this.deps.getLocalGitArgs(repo)[0] ?? {},
        ownerRepo,
        expectedGhAccount
      )
    }
    return ownerRepo
      ? listAssignableUsers(
          repo.path,
          repo.issueSourcePreference,
          getRepoRoutingConnectionId(repo),
          this.deps.getLocalGitArgs(repo)[0] ?? {},
          ownerRepo
        )
      : listAssignableUsers(
          repo.path,
          repo.issueSourcePreference,
          getRepoRoutingConnectionId(repo),
          ...this.deps.getLocalGitArgs(repo)
        )
  }

  getGitHubRateLimit(options?: {
    force?: boolean
  }): Promise<Awaited<ReturnType<typeof getRateLimit>>> {
    return getRateLimit(options)
  }

  async listGitHubBindableAccounts(
    repoSelector: string,
    options?: { refreshCapability?: boolean }
  ): Promise<Awaited<ReturnType<typeof listGhAccountBindingInventory>>> {
    const repo = await this.deps.resolveRepo(repoSelector)
    const localGitOptions = this.deps.getLocalGitArgs(repo)[0] ?? {}
    const requiredHost = await resolveGhAccountRequiredHost(repo, localGitOptions)
    return listGhAccountBindingInventory(localGitOptions, {
      refreshCapability: options?.refreshCapability === true,
      ...(requiredHost ? { requiredHost } : {})
    })
  }

  async validateGitHubAccountBinding(
    repoSelector: string,
    binding: { host: string; user: string; kind?: 'user' | 'app' }
  ): Promise<Awaited<ReturnType<typeof validateGhAccountBinding>>> {
    const repo = await this.deps.resolveRepo(repoSelector)
    const localGitOptions = this.deps.getLocalGitArgs(repo)[0] ?? {}
    const requiredHost = await resolveGhAccountRequiredHost(repo, localGitOptions)
    return validateGhAccountBinding(binding, localGitOptions, requiredHost ? { requiredHost } : {})
  }

  async appGitCredential(
    repoSelector: string | undefined,
    requestPath: string,
    asApp?: boolean
  ): Promise<GithubAppGitCredentialResult> {
    if (asApp) {
      // A bot acting as this host's App: the installation decides which repositories answer.
      return appCredentialForRepo(requestPath)
    }
    const started = repoSelector
    if (!started) {
      throw new Error(
        'Orca cannot tell which project this push is in, so it cannot read an App binding.'
      )
    }
    const repo = await this.deps.resolveRepo(started)
    const binding = normalizeGhAccountBinding(repo.ghAccount)
    if (!isAppGhAccountBinding(binding) || !binding) {
      throw new Error(
        'This project is not bound to the GitHub App, so there is no App token for git. Bind it in Settings › Project, or push as your own account.'
      )
    }
    const ownRepos = gitRemoteIdentityKeys(repo.gitRemoteIdentity)
      .map(githubRepoFullNameFromRemoteKey)
      .filter((fullName): fullName is string => fullName !== null)
      .map((fullName) => fullName.toLowerCase())
    if (ownRepos.length === 0) {
      throw new Error(
        'Orca cannot tell which GitHub repository this project is: it has no github.com remote. Add one, or clear this project’s GitHub account so git uses your own login.'
      )
    }
    const requested = githubRepoFullNameFromCredentialPath(requestPath)
    if (!requested || !ownRepos.includes(requested)) {
      throw new Error(
        `git asked for ${requested ?? 'a repository it did not name'}, which is not this project, so Orca did not hand it the GitHub App’s token.`
      )
    }
    const credentials = await readGithubAppCredentials()
    const owner = githubRepoOwner(requested)
    const minted = await githubAppBoundToken({
      host: binding.host,
      owner,
      credentials,
      fetch: getMainHttpClient().fetch
    })
    const slug = credentials?.slug ?? binding.user.replace(GITHUB_APP_BOT_SUFFIX, '')
    return { username: githubAppBotLogin(slug), password: minted.token }
  }
}

import type { ORCA_YAML_TOP_LEVEL_KEYS } from './orca-yaml-top-level-keys'
import { parseDocument } from 'yaml'
import { isOrcaYamlConversionWithinLimit } from './orca-yaml-merge-expansion'
import type { OrcaHooks } from './orca-yaml-hook-types'
import {
  normalizeDefaultTabs,
  normalizeProjectCommands,
  normalizeSecretDeclarations
} from './orca-yaml-project-fields'
import { isOrcaYamlTextWithinLimit, MAX_ORCA_YAML_ALIAS_COUNT } from './orca-yaml-file-limit'
// The fork's split modules live one level up until they move under workspace-setup with theirs.
import { asTrimmedString } from '../orca-yaml-fields'
import { asPlainRecord } from '../validation/plain-record'
import { normalizeVmRecipes } from '../orca-yaml-vm-recipes'

// Bound work requested by one repository file.
const MAX_SHARED_DIRECTORIES = 100

type OrcaYamlTopLevel = Partial<Record<(typeof ORCA_YAML_TOP_LEVEL_KEYS)[number], unknown>>

/** Normalize safe repo-relative paths. Reject internal ./ rather than collapsing it: Git reports the collapsed path,
 * so stored comparisons would miss and symlinks would appear permanently untracked. */
function normalizeSharedDirectories(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return []
  }

  const seen = new Set<string>()
  for (const entry of value.slice(0, MAX_SHARED_DIRECTORIES)) {
    const raw = asTrimmedString(entry)
    if (!raw) {
      continue
    }
    const normalized = raw.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
    const segments = normalized.split('/')
    if (
      !normalized ||
      normalized.startsWith('/') ||
      /^[a-zA-Z]:/.test(normalized) ||
      segments.includes('..') ||
      segments.includes('.') ||
      segments.includes('') ||
      segments.includes('.git')
    ) {
      continue
    }
    seen.add(normalized)
  }
  return Array.from(seen)
}

export function parseOrcaYaml(content: string): OrcaHooks | null {
  return parseOrcaYamlFile(content) ?? null
}

// A parse failure can be a partially written file. A valid file without hooks can stay cached.
export function parseOrcaYamlFile(content: string): OrcaHooks | null | undefined {
  if (!isOrcaYamlTextWithinLimit(content)) {
    return undefined
  }

  let root: unknown
  try {
    const document = parseDocument(content, {
      keepSourceTokens: false,
      merge: true,
      logLevel: 'silent',
      prettyErrors: false,
      uniqueKeys: true
    })
    if (document.errors.length > 0 || !isOrcaYamlConversionWithinLimit(document)) {
      return undefined
    }
    root = document.toJS({ maxAliasCount: MAX_ORCA_YAML_ALIAS_COUNT })
  } catch {
    return undefined
  }

  const record: OrcaYamlTopLevel | null = asPlainRecord(root)
  if (!record) {
    return null
  }

  const scriptsRecord = asPlainRecord(record.scripts)
  const setup = scriptsRecord ? asTrimmedString(scriptsRecord.setup) : undefined
  const initialize = scriptsRecord ? asTrimmedString(scriptsRecord.initialize) : undefined
  const refresh = scriptsRecord ? asTrimmedString(scriptsRecord.refresh) : undefined
  const archive = scriptsRecord ? asTrimmedString(scriptsRecord.archive) : undefined
  const setupAgentStartupPolicy =
    record.setupAgentStartupPolicy === 'start-immediately' ||
    record.setupAgentStartupPolicy === 'wait-for-setup'
      ? record.setupAgentStartupPolicy
      : undefined
  const issueCommand = asTrimmedString(record.issueCommand)
  const defaultTabs = normalizeDefaultTabs(record.defaultTabs)
  const commands = normalizeProjectCommands(record.commands)
  const secrets = normalizeSecretDeclarations(record.secrets)
  const environmentRecipeParse = normalizeVmRecipes(record.environmentRecipes)
  const environmentRecipes = environmentRecipeParse.recipes
  const environmentRecipeDiagnostics = environmentRecipeParse.diagnostics
  const worktreeRecord = asPlainRecord(record.worktree)
  const sharedDirectories = worktreeRecord
    ? normalizeSharedDirectories(worktreeRecord.sharedDirectories)
    : []
  const worktreeInclude = worktreeRecord ? normalizeSharedDirectories(worktreeRecord.include) : []

  if (
    !setup &&
    !initialize &&
    !refresh &&
    !archive &&
    !issueCommand &&
    !setupAgentStartupPolicy &&
    defaultTabs.length === 0 &&
    commands.length === 0 &&
    secrets.length === 0 &&
    environmentRecipes.length === 0 &&
    environmentRecipeDiagnostics.length === 0 &&
    sharedDirectories.length === 0 &&
    worktreeInclude.length === 0
  ) {
    return null
  }

  return {
    scripts: {
      ...(setup ? { setup } : {}),
      ...(initialize ? { initialize } : {}),
      ...(refresh ? { refresh } : {}),
      ...(archive ? { archive } : {})
    },
    ...(setupAgentStartupPolicy ? { setupAgentStartupPolicy } : {}),
    ...(issueCommand ? { issueCommand } : {}),
    ...(defaultTabs.length > 0 ? { defaultTabs } : {}),
    ...(commands.length > 0 ? { commands } : {}),
    ...(secrets.length > 0 ? { secrets } : {}),
    ...(environmentRecipes.length > 0 ? { environmentRecipes } : {}),
    ...(environmentRecipeDiagnostics.length > 0 ? { environmentRecipeDiagnostics } : {}),
    ...(sharedDirectories.length > 0 || worktreeInclude.length > 0
      ? {
          worktree: {
            ...(sharedDirectories.length > 0 ? { sharedDirectories } : {}),
            ...(worktreeInclude.length > 0 ? { include: worktreeInclude } : {})
          }
        }
      : {})
  }
}

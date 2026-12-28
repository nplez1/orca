import { realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { readHooksJson } from '../agent-hooks/installation/configuration/hooks-json-read'
import { writeHooksJson } from '../agent-hooks/installation/configuration/hooks-json-write'
import { qoderUserConfigDir } from './qoder-config-dir'
import { isPlainRecord } from '#shared/validation/plain-record'

// permissions.trustDirectories shape shared by Qoder 1.1.64 (written on folder-trust accept) and Qwen Code 1.0.
export function withTrustDirectory(
  config: Record<string, unknown>,
  workspacePath: string
): Record<string, unknown> | null {
  if (config.permissions !== undefined && !isPlainRecord(config.permissions)) {
    return null
  }
  const permissions = isPlainRecord(config.permissions) ? config.permissions : {}
  if (permissions.trustDirectories !== undefined && !Array.isArray(permissions.trustDirectories)) {
    return null
  }
  const existing = Array.isArray(permissions.trustDirectories) ? permissions.trustDirectories : []
  if (existing.includes(workspacePath)) {
    return config
  }
  return {
    ...config,
    permissions: { ...permissions, trustDirectories: [...existing, workspacePath] }
  }
}

export async function markQoderWorkspaceTrusted(
  workspacePath: string,
  env: Readonly<Record<string, string | undefined>>,
  home: string,
  configDirName: '.qoder' | '.qoder-cn'
): Promise<void> {
  let canonicalPath = workspacePath
  try {
    // Why async: realpath probes the workspace's volume, and a stalled one would freeze the app.
    canonicalPath = await realpath(workspacePath)
  } catch {
    // Missing paths retain their supplied spelling.
  }
  const configPath = join(qoderUserConfigDir(env, home, configDirName), 'settings.json')
  const config = readHooksJson(configPath)
  if (!config) {
    return
  }
  const updated = withTrustDirectory(config, canonicalPath)
  if (updated && updated !== config) {
    writeHooksJson(configPath, updated)
  }
}

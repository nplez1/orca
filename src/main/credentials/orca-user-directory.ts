import { mkdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { HOME_DIRECTORY_NAME } from '../../shared/app-directory-names'

export function orcaUserDir(): string {
  return join(homedir(), HOME_DIRECTORY_NAME)
}

export async function ensureOrcaUserDir(): Promise<void> {
  const dir = orcaUserDir()
  try {
    await stat(dir)
  } catch {
    await mkdir(dir, { recursive: true })
  }
}

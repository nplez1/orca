import { execFile } from 'node:child_process'
import { runProcess } from '@orca/process-host'

const KEYCHAIN_COMMAND_TIMEOUT_MS = 3_000
// Timers run before I/O, so after a stall the loop needs time to deliver a finished child's output.
const PENDING_OUTPUT_GRACE_MS = 250
const SECURITY_BINARY = '/usr/bin/security'
const SECURITY_INTERACTIVE_MAX_LINE_BYTES = 4096
const UNSAFE_KEYCHAIN_NAME = /[\r\n"\\]/

type SecurityCommandResult = {
  stdout: string
  stderr: string
}

export function isKeychainNotFoundError(error: unknown): boolean {
  const code =
    error && typeof error === 'object' && 'code' in error
      ? (error as { code?: unknown }).code
      : undefined
  const message =
    error && typeof error === 'object'
      ? `${String((error as { stderr?: unknown }).stderr ?? '')} ${String(
          (error as { message?: unknown }).message ?? ''
        )}`.toLowerCase()
      : String(error).toLowerCase()
  return code === 44 || message.includes('could not be found') || message.includes('not be found')
}

function startReadDeadline(timeoutMs: number, onTimeout: (error: Error) => void): () => void {
  let timer = setTimeout(() => {
    timer = setTimeout(() => {
      onTimeout(
        Object.assign(new Error(`security timed out after ${timeoutMs}ms`), {
          code: 'ETIMEDOUT',
          stderr: ''
        })
      )
    }, PENDING_OUTPUT_GRACE_MS)
  }, timeoutMs)
  return () => clearTimeout(timer)
}

/** Stops this caller's wait without killing the `security` process behind a shared read. */
export function waitForSharedKeychainRead(read: Promise<string | null>): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const cancelDeadline = startReadDeadline(KEYCHAIN_COMMAND_TIMEOUT_MS, reject)
    void read.then(resolve, reject).finally(cancelDeadline)
  })
}

export function execSecurityCommand(
  args: string[],
  connect?: (child: ReturnType<typeof execFile>) => void,
  keychainCommandTimeoutMs = KEYCHAIN_COMMAND_TIMEOUT_MS
): Promise<SecurityCommandResult> {
  return new Promise((resolve, reject) => {
    let settled = false
    let child: ReturnType<typeof execFile> | undefined
    const cancelDeadline = startReadDeadline(keychainCommandTimeoutMs, (error) =>
      settle(() => {
        child?.kill()
        reject(error)
      })
    )

    const settle = (callback: () => void): void => {
      if (settled) {
        return
      }
      settled = true
      cancelDeadline()
      callback()
    }

    // No execFile `timeout`: on expiry it discards output the child already wrote.
    try {
      child = execFile('security', args, { encoding: 'utf8' }, (error, stdout, stderr) => {
        if (error) {
          settle(() => reject(Object.assign(error, { stdout, stderr })))
          return
        }
        settle(() => resolve({ stdout, stderr }))
      })
      connect?.(child)
    } catch (error) {
      child?.kill()
      settle(() => reject(error))
    }
  })
}

/**
 * `security -X` takes the password hex-encoded.
 *
 * Why hex rather than `-w`: Claude Code writes its own item this way, so each tool can read what
 * the other writes, and it survives a value that is not entirely printable — `security` answers
 * those back as hex, which is why the reader decodes it.
 */
export function encodeKeychainPayload(contents: string): string {
  return Buffer.from(contents, 'utf8').toString('hex')
}

/** Inverse of the hex form above; a printable item is returned as `security` printed it. */
export function decodeKeychainPayload(stdout: string): string {
  const value = stdout.trim()
  if (value === '' || value.startsWith('{') || !/^(?:[0-9a-f]{2})+$/i.test(value)) {
    return value
  }
  const decoded = Buffer.from(value, 'hex').toString('utf8')
  return decoded.startsWith('{') ? decoded : value
}

/**
 * Update an existing item in place.
 *
 * Why `-U`: Claude created these items with this same tool, so updating the data keeps the item,
 * its account and its access control list — a delete-and-add would ask the user for access again.
 */
export async function writeKeychainPassword(
  service: string,
  account: string,
  contents: string
): Promise<void> {
  if (process.platform !== 'darwin') {
    throw new Error('Writing a macOS Keychain item is only supported on macOS.')
  }
  if (UNSAFE_KEYCHAIN_NAME.test(service) || UNSAFE_KEYCHAIN_NAME.test(account)) {
    throw new Error('The macOS Keychain item name is invalid.')
  }
  const encoded = encodeKeychainPayload(contents)
  const line = `add-generic-password -U -s "${service}" -a "${account}" -X "${encoded}"\n`
  const interactive = Buffer.byteLength(line) <= SECURITY_INTERACTIVE_MAX_LINE_BYTES
  if (!interactive) {
    console.warn(
      `[macos-keychain] item payload (${Buffer.byteLength(encoded)} bytes) exceeds the security -i line limit; writing via argv`
    )
  }
  await writeKeychainItem(
    interactive
      ? ['-i']
      : ['add-generic-password', '-U', '-s', service, '-a', account, '-X', encoded],
    interactive ? line : undefined,
    `${service}/${account}`
  )
}

async function writeKeychainItem(
  args: string[],
  input: string | undefined,
  item: string
): Promise<void> {
  let code: number | null = null
  try {
    const result = await runProcess({
      program: SECURITY_BINARY,
      args,
      input,
      timeoutMs: KEYCHAIN_COMMAND_TIMEOUT_MS,
      maxOutputBytes: 64 * 1024
    })
    if (result.code === 0 && !result.timedOut && !result.signal && !result.outputTruncated) {
      return
    }
    code = result.code
  } catch {
    code = null
  }
  const failure = new Error(`Could not write macOS Keychain item ${item}.`)
  throw code === null ? failure : Object.assign(failure, { code })
}

export async function readKeychainPassword(
  service: string,
  account: string,
  timeoutMs = KEYCHAIN_COMMAND_TIMEOUT_MS
): Promise<string | null> {
  if (process.platform !== 'darwin') {
    return null
  }
  try {
    const { stdout } = await execSecurityCommand(
      ['find-generic-password', '-s', service, '-a', account, '-w'],
      undefined,
      timeoutMs
    )
    const contents = decodeKeychainPayload(stdout)
    if (contents) {
      return contents
    }
    throw new Error(`Could not read macOS Keychain item ${service}/${account}.`)
  } catch (error) {
    if (isKeychainNotFoundError(error)) {
      return null
    }
    throw error
  }
}

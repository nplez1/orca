import type { IpcMainInvokeEvent } from 'electron'
import { isFullTrustRendererSender } from '../../ipc/renderer-requests/main-renderer-sender-trust'

export function isTrustedClipboardSender(event: IpcMainInvokeEvent): boolean {
  return isFullTrustRendererSender(event.sender)
}

export function assertTrustedClipboardSender(event: IpcMainInvokeEvent): void {
  if (!isTrustedClipboardSender(event)) {
    throw new Error('Unauthorized clipboard IPC sender')
  }
}

export function assertTrustedClipboardTextSender(event: IpcMainInvokeEvent): void {
  // Why no pop-out admission: the fork deleted that surface, and dead code has no business adding
  // an admission to a clipboard trust check (local/sync/expected-deletions.json, dashboard-delivery).
  if (!isTrustedClipboardSender(event)) {
    throw new Error('Unauthorized clipboard IPC sender')
  }
}

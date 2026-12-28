import { shell, type WebContents } from 'electron'
import { normalizeExternalBrowserUrl } from '../../../shared/browser/navigation/browser-url'
import {
  adoptFloatingDragRow,
  floatingDragRowOpenResponse,
  floatingDragRowSupported
} from '../ownership/floating-drag-row-window'
import { isRendererDocumentNavigation } from './renderer-document-navigation'
import { relayContextualLink, forgetContextualLinkRouter } from '../contextual-link-relay'

/** Route a link the renderer did not handle in-app; only a window without a router opens it in the OS browser. */
function openExternalLink(contents: WebContents, url: string): void {
  const externalUrl = normalizePrivilegedExternalUrl(url)
  if (externalUrl && !relayContextualLink(contents, externalUrl)) {
    void shell.openExternal(externalUrl)
  }
}

// Allow only Orca's plain support address (no query string, headers, or other recipients).
const ALLOWED_PRIVILEGED_MAILTO_URLS = new Set(['mailto:help@stably.ai'])

export function normalizePrivilegedExternalUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim()
  if (ALLOWED_PRIVILEGED_MAILTO_URLS.has(trimmed.toLowerCase())) {
    return trimmed
  }
  return normalizeExternalBrowserUrl(rawUrl)
}

/** Keep remote documents from inheriting an Orca window's privileged preload. */
export function installPrivilegedWindowNavigationPolicy(contents: WebContents): void {
  // Why a committed navigation, not `did-start-navigation`: the latter precedes the throttle
  // that emits `will-navigate`, so clearing there would disarm the relay for the very handler
  // that cancels the navigation — the document survives and would never re-announce.
  contents.on('did-navigate', () => forgetContextualLinkRouter(contents))
  contents.on('render-process-gone', () => forgetContextualLinkRouter(contents))

  contents.setWindowOpenHandler((details) => {
    const floatingRow = floatingDragRowOpenResponse(contents, details)
    if (floatingRow) {
      return floatingRow
    }
    const { url } = details
    openExternalLink(contents, url)
    return { action: 'deny' }
  })

  if (floatingDragRowSupported()) {
    // Every other open is denied above, so any created window is the floating row.
    contents.on('did-create-window', (window, { frameName }) =>
      adoptFloatingDragRow(contents, window, frameName)
    )
  }

  contents.on('will-navigate', (event, url) => {
    // Allow own-document reloads or lazy-chunk recovery silently fails without an unload-prevented signal.
    if (isRendererDocumentNavigation(contents.getURL(), url)) {
      return
    }
    openExternalLink(contents, url)
    event.preventDefault()
  })
}

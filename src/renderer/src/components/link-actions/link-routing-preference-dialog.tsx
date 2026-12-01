import React, { Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { lazyWithRetry } from '@/app-shell/startup/lazy-with-retry'
import { useLatchedOpen } from '@/app-shell/root-surfaces/use-latched-open'
import { useAppStore } from '@/store'
import {
  LinkRoutingPreferenceDialogContext,
  type LinkRoutingPreferenceDialogContextValue
} from './link-routing-preference-dialog-context'
import type { LinkRoutingPreferenceDialogRequest } from './LinkRoutingPreferenceDialogSurface'

const LazyLinkRoutingPreferenceDialogSurface = lazyWithRetry(
  () =>
    import('./LinkRoutingPreferenceDialogSurface').then((module) => ({
      default: module.LinkRoutingPreferenceDialogSurface
    })),
  { reloadKey: 'link-routing-preference-dialog-surface' }
)

const PREVIEW_STORAGE_KEY = 'orca.previewLinkRoutingPreferenceDialog'
const PREVIEW_DEFAULT_STORAGE_KEY = `${PREVIEW_STORAGE_KEY}.default`

export function LinkRoutingPreferenceDialogProvider({
  children
}: {
  children: React.ReactNode
}): React.JSX.Element {
  const nextIdRef = useRef(0)
  const [queue, setQueue] = useState<LinkRoutingPreferenceDialogRequest[]>([])
  const activeRequest = queue[0] ?? null
  const hasOpened = useLatchedOpen(activeRequest !== null)
  const setContextualToursBlockingSurfaceVisible = useAppStore(
    (s) => s.setContextualToursBlockingSurfaceVisible
  )

  useEffect(() => {
    setContextualToursBlockingSurfaceVisible(activeRequest !== null)
    return () => setContextualToursBlockingSurfaceVisible(false)
  }, [activeRequest, setContextualToursBlockingSurfaceVisible])

  const requestPreference = useCallback<LinkRoutingPreferenceDialogContextValue>((options = {}) => {
    return new Promise((resolve) => {
      const request: LinkRoutingPreferenceDialogRequest = {
        id: nextIdRef.current,
        options,
        resolve
      }
      nextIdRef.current += 1
      setQueue((currentQueue) => [...currentQueue, request])
    })
  }, [])

  useEffect(() => {
    if (!import.meta.env.DEV || typeof window === 'undefined') {
      return
    }
    if (window.sessionStorage.getItem(PREVIEW_STORAGE_KEY) !== '1') {
      return
    }
    const previewDefault = window.sessionStorage.getItem(PREVIEW_DEFAULT_STORAGE_KEY)
    window.sessionStorage.removeItem(PREVIEW_STORAGE_KEY)
    window.sessionStorage.removeItem(PREVIEW_DEFAULT_STORAGE_KEY)
    void requestPreference({
      openLinksInAppDefault: previewDefault === 'orca',
      preview: true,
      url: 'https://github.com/stablyai/orca/pull/1234'
    })
  }, [requestPreference])

  const settleRequest = useCallback(
    (request: LinkRoutingPreferenceDialogRequest, openInOrca: boolean) => {
      request.resolve(openInOrca)
      setQueue((currentQueue) => {
        if (currentQueue[0]?.id === request.id) {
          return currentQueue.slice(1)
        }
        return currentQueue.filter((queuedRequest) => queuedRequest.id !== request.id)
      })
    },
    []
  )

  return (
    <LinkRoutingPreferenceDialogContext.Provider value={requestPreference}>
      {children}
      {/* Dismissing keeps the current default: closing must not pick a destination nobody chose. */}
      <Dialog
        open={activeRequest !== null}
        onOpenChange={(open) => !open && settleActiveRequest(openLinksInAppDefault)}
      >
        <DialogContent size="confirm" overlayClassName="!z-[140]" className="!z-[150]">
          <DialogHeader>
            <DialogTitle>
              {openLinksInAppDefault
                ? t(
                    'components.link.routing.preference.dialog.keepInOrcaTitle',
                    'Keep terminal links in Orca?'
                  )
                : t(
                    'components.link.routing.preference.dialog.openInOrcaTitle',
                    'Open terminal links in Orca?'
                  )}
            </DialogTitle>
            <DialogDescription>
              {t(
                'components.link.routing.preference.dialog.shortcutSummary',
                '{{shortcut}}-click opens your system browser once. Change this in Settings.',
                { shortcut: systemBrowserShortcut }
              )}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" size="sm" onClick={() => settleActiveRequest(false)}>
              {t(
                'auto.components.link.routing.preference.dialog.system.button',
                'Use system browser'
              )}
            </Button>
            <Button size="sm" autoFocus onClick={() => settleActiveRequest(true)}>
              {openLinksInAppDefault
                ? t('auto.components.link.routing.preference.dialog.keep.orca.button', 'Keep Orca')
                : t('auto.components.link.routing.preference.dialog.orca.button', 'Open in Orca')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </LinkRoutingPreferenceDialogContext.Provider>
  )
}

import { useEffect } from 'react'
import { isPairedWebClientWindow } from '@/app-shell/chrome/desktop-window-chrome'
import { appStoreActions } from '@/store/actions'
import { isMac } from './app-window-chrome'
import {
  recordUiHangLifecycleEvent,
  recordUiHangOperation
} from '@/lib/ui-hang-diagnostics/record-ui-hang-operation'

/** Why module-level: a try/finally in the component body bails React Compiler out of the whole hook. */
function refreshVisibleGitHub(): void {
  const startedAtMs = performance.now()
  try {
    appStoreActions.refreshAllGitHub()
    appStoreActions.bumpGitHubPRVisibleRefreshGeneration()
  } finally {
    recordUiHangOperation('window-visible-github-refresh', startedAtMs)
  }
}

/** Window-visibility reactions that must run app-wide, not per-surface. */
export function useWindowVisibilityEffects(): void {
  useEffect(() => {
    const handler = (): void => {
      if (document.visibilityState === 'visible') {
        recordUiHangLifecycleEvent('document-visible')
        refreshVisibleGitHub()
      } else {
        recordUiHangLifecycleEvent('document-hidden')
        appStoreActions.reportVisibleGitHubPRRefreshCandidates([], Date.now())
      }
    }
    document.addEventListener('visibilitychange', handler)
    return () => document.removeEventListener('visibilitychange', handler)
  }, [])

  // macOS occlusion can leave dvh stale because focus only invalidates. Relay hidden→visible to main’s full repaint so the status bar is not clipped (STA-2383).
  useEffect(() => {
    if (!isMac || isPairedWebClientWindow()) {
      return
    }
    const handler = (): void => {
      if (document.visibilityState !== 'visible') {
        return
      }
      window.api?.ui?.notifyWindowRevealed?.()
    }
    document.addEventListener('visibilitychange', handler)
    return () => document.removeEventListener('visibilitychange', handler)
  }, [])
}

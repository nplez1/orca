import { useCallback, useEffect, useState } from 'react'
import { ExternalLink, Star, X } from 'lucide-react'
import { Card } from '../ui/card'
import { Button } from '../ui/button'
import { useMountedRef } from '@/hooks/useMountedRef'
import { ORCA_REPOSITORY_URL } from '../../../../shared/orca-repository'
import { useTranslate } from '@/i18n/use-translate'

type StarNagMode = 'gh' | 'web'

/** Main owns visibility thresholds and GitHub checks. Keep the card until explicit action; nonterminal exits persist a cooldown. */
export function StarNagCard(): React.JSX.Element | null {
  const [visible, setVisible] = useState(false)
  const [busy, setBusy] = useState(false)
  const [mode, setMode] = useState<StarNagMode>('gh')

  useEffect(() => {
    const unsubscribeShow = window.api.starNag.onShow((payload) => {
      if (payload?.surface && payload.surface !== 'card') {
        setBusy(false)
        setVisible(false)
        return
      }
      setMode(payload?.mode === 'web' ? 'web' : 'gh')
      setVisible(true)
    })
    const unsubscribeHide = window.api.starNag.onHide(() => {
      setBusy(false)
      setVisible(false)
    })
    return () => {
      unsubscribeShow()
      unsubscribeHide()
    }
  }, [])

  if (!visible) {
    return null
  }

  const primaryActionClass =
    'min-w-0 flex-1 gap-1.5 border-amber-400/60 bg-amber-400/15 text-amber-800 hover:bg-amber-400/25 dark:text-amber-100'

  const handleStar = async (): Promise<void> => {
    if (busy) {
      return
    }
    const openGithubFallback = async (): Promise<boolean> => {
      try {
        await window.api.shell.openUrl(ORCA_REPOSITORY_URL)
        await window.api.starNag.openWeb()
        if (mountedRef.current) {
          setVisible(false)
        }
        return true
      } catch {
        // Retain the prompt if browser handoff fails so users can retry or choose another action.
        return false
      }
    }
    if (mode === 'web') {
      setBusy(true)
      try {
        await openGithubFallback()
      } finally {
        if (mountedRef.current) {
          setBusy(false)
        }
      }
      return
    }
    setBusy(true)
    let ok = false
    try {
      ok = await window.api.starNag.starOrca()
    } catch {
      ok = false
    }
    try {
      if (!ok) {
        // A failed direct star falls back to explicit browser handoff.
        if (mountedRef.current) {
          setMode('web')
        }
        return
      }
      if (mountedRef.current) {
        setVisible(false)
      }
    } finally {
      if (mountedRef.current) {
        setBusy(false)
      }
    }
  }

  return (
    <Suspense fallback={null}>
      <LazyStarNagCardBody
        mode={mode}
        busy={busy}
        onSetMode={setMode}
        onSetBusy={setBusy}
        onSetVisible={setVisible}
        openRepoUrl={openOrcaRepoUrl}
      />
    </Suspense>
  )
}

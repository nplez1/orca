import { useCallback } from 'react'
import type { Platform } from './MobileHero'
import { ANDROID_INSTALL_GUIDE_URL, getInstallCopy } from './mobile-platform-copy'

export function useMobileInstallActions(platform: Platform): {
  openAndroidInstallGuide: () => void
  openInstallUrl: () => void
} {
  const openInstallUrl = useCallback((): void => {
    void window.api.shell.openUrlInSystemBrowser(getInstallCopy(platform).url)
  }, [platform])

  const openAndroidInstallGuide = useCallback((): void => {
    void window.api.shell.openUrlInSystemBrowser(ANDROID_INSTALL_GUIDE_URL)
  }, [])

  return { openAndroidInstallGuide, openInstallUrl }
}

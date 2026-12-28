import { translate } from '@/i18n/i18n'
import type { Translate } from '@/i18n/use-translate'
import type { SettingsSearchEntry } from '../../search/settings-search'
import { searchKeywords } from '../../search/settings-search-keywords'

export function getBrowserLinkRoutingShortcutLabel(
  platform: { isMac: boolean },
  t: Translate = translate
): string {
  return platform.isMac
    ? t('auto.components.settings.BrowserLinkRoutingSetting.shortcutMac', '⇧⌘-click')
    : t('auto.components.settings.BrowserLinkRoutingSetting.shortcutOther', '⇧+Ctrl+click')
}

// Modifier inversion changes always-copy; use complete localized variants because sentence suffixes cannot be safely stitched across locales.
export function getBrowserLinkRoutingDescription(
  platform: { isMac: boolean },
  modifierInverts = false,
  t: Translate = translate
): string {
  if (modifierInverts) {
    return t(
      'auto.components.settings.BrowserLinkRoutingSetting.descriptionBase',
      'Open web links in Orca. Sign-in pages still use your system browser.'
    )
  }
  return t(
    'auto.components.settings.BrowserLinkRoutingSetting.description',
    'Open web links in Orca. Sign-in pages and {{shortcut}} use your system browser.',
    { shortcut: getBrowserLinkRoutingShortcutLabel(platform, t) }
  )
}

/** Share destination copy with search, which indexes the alternate title because its routing mode is fixed to false. */
export function getLinkRoutingModifierTitle(
  openLinksInApp: boolean,
  t: Translate = translate
): string {
  return openLinksInApp
    ? t(
        'auto.components.settings.BrowserLinkRoutingModifierSetting.titleSystem',
        'Hold Shift to open in your web browser'
      )
    : t(
        'auto.components.settings.BrowserLinkRoutingModifierSetting.titleOrca',
        'Hold Shift to open in Orca'
      )
}

// Orca describes enabled inversion; while disabled the chord still opens the system browser.
export function getLinkRoutingModifierDescription(
  {
    openLinksInApp,
    isMac
  }: {
    openLinksInApp: boolean
    isMac: boolean
  },
  t: Translate = translate
): string {
  const chord = isMac ? '⇧⌘' : '⇧+Ctrl'
  return openLinksInApp
    ? t(
        'auto.components.settings.BrowserLinkRoutingModifierSetting.descriptionSystem',
        'Use {{chord}}+click to open a link in your system browser.',
        { chord }
      )
    : t(
        'auto.components.settings.BrowserLinkRoutingModifierSetting.descriptionOrca',
        'Use {{chord}}+click to open a link in Orca instead of your system browser.',
        { chord }
      )
}

/** Both destinations, so a search for either one finds the routing preference. */
export function getLinkRoutingDestinationKeywords(t: Translate = translate): string[] {
  return [
    t('auto.components.settings.BrowserLinkRoutingSetting.inAppOption', 'In-App Browser'),
    t('auto.components.settings.BrowserLinkRoutingSetting.systemOption', 'System Browser'),
    t(
      'auto.components.settings.BrowserLinkRoutingSetting.destinationAriaLabel',
      'Default link destination'
    )
  ]
}

/** Indexes the modifier toggle, which is built with openLinksInApp false so both titles are searchable. */
export function getLinkRoutingModifierSearchEntry(
  platform: { isMac: boolean },
  t: Translate = translate
): SettingsSearchEntry {
  const modifierKeyword = platform.isMac
    ? t('auto.components.settings.browser.search.linkRoutingModifier.cmd', 'cmd')
    : t('auto.components.settings.browser.search.linkRoutingModifier.ctrl', 'ctrl')
  return {
    title: getLinkRoutingModifierTitle(false, t),
    description: getLinkRoutingModifierDescription(
      {
        openLinksInApp: false,
        isMac: platform.isMac
      },
      t
    ),
    keywords: searchKeywords(
      [
        ['auto.components.settings.browser.search.2d2d995c58', 'browser'],
        ['auto.components.settings.browser.search.bea27bac4b', 'links'],
        ['auto.components.settings.browser.search.90425d313c', 'shift'],
        ['auto.components.settings.browser.search.linkRoutingModifier.routing', 'routing'],
        ['auto.components.settings.browser.search.linkRoutingModifier.modifier', 'modifier'],
        ['auto.components.settings.browser.search.linkRoutingModifier.invert', 'invert'],
        ['auto.components.settings.browser.search.linkRoutingModifier.opposite', 'opposite'],
        getLinkRoutingModifierTitle(true, t),
        modifierKeyword
      ],
      t
    )
  }
}

function getLinkRoutingBackgroundTitle(t: Translate = translate): string {
  return t(
    'auto.components.settings.BrowserLinkRoutingBackgroundSetting.title',
    'Open links in the background'
  )
}

function getLinkRoutingBackgroundDescription(t: Translate = translate): string {
  return t(
    'auto.components.settings.BrowserLinkRoutingBackgroundSetting.description',
    'Open links from terminals, chats and Markdown without moving focus.'
  )
}

export function getLinkRoutingBackgroundSearchEntry(t?: Translate): SettingsSearchEntry {
  return {
    title: getLinkRoutingBackgroundTitle(t),
    description: getLinkRoutingBackgroundDescription(t),
    keywords: searchKeywords(
      [
        ['auto.components.settings.browser.search.2d2d995c58', 'browser'],
        ['auto.components.settings.browser.search.bea27bac4b', 'links'],
        ['auto.components.settings.browser.search.linkRoutingBackground.background', 'background'],
        ['auto.components.settings.browser.search.linkRoutingBackground.focus', 'focus'],
        ['auto.components.settings.browser.search.linkRoutingBackground.tab', 'tab']
      ],
      t
    )
  }
}

export function getLinkPlacementSearchEntry(t: Translate = translate): SettingsSearchEntry {
  return {
    title: t('auto.components.settings.BrowserLinkPlacementSetting.title', 'Open links as'),
    description: t(
      'auto.components.settings.BrowserLinkPlacementSetting.description',
      'Split opens beside the current pane. Tab opens inside it.'
    ),
    keywords: searchKeywords(
      [
        ['auto.components.settings.browser.search.2d2d995c58', 'browser'],
        ['auto.components.settings.browser.search.bea27bac4b', 'links'],
        ['auto.components.settings.browser.search.linkPlacement.split', 'split'],
        ['auto.components.settings.browser.search.linkRoutingBackground.tab', 'tab'],
        ['auto.components.settings.browser.search.linkPlacement.group', 'group']
      ],
      t
    )
  }
}

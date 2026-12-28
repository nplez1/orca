import type { TopLevelView } from '../../../../../shared/ui-chrome/ui-chrome-types'

/** Sidebar companion drawers belong to the page they opened on; returning to Workspaces keeps them. */
export function isPageNavigation(previous: TopLevelView, next: TopLevelView): boolean {
  return next !== previous && next !== 'terminal'
}

import type { RuntimeClientTarget } from '../../../../shared/remote-runtime/host-catalog/runtime-client-target'
import {
  rowLessSourceTarget,
  type RowLessSource
} from '@/runtime/hosts/selection/default-creation-host'

/**
 * Owner-routed Jira source. Every Jira read and write resolves the owner here, so a board or issue
 * read lands on the resource's host even when another server is the Active Server.
 */
export type RuntimeJiraSettings = RowLessSource

export function getJiraRuntimeTarget(source: RuntimeJiraSettings): RuntimeClientTarget {
  return rowLessSourceTarget(source)
}

import type { TaskPageGroups } from './task-page-groups'
import { TaskPageLinearFilters } from './linear/Filters'
import { TaskPageJiraFilters } from './jira/Filters'
import { TaskPageGitLabFilters } from './gitlab/Filters'
import { TaskPageListBands } from './ListBands'
import { jiraBoardOwnsSurface } from '../task-page-jira-board-model'
export function TaskPageProviderFilters({
  groups
}: {
  groups: TaskPageGroups
}): React.JSX.Element | null {
  const { linearConnected, jiraConnected } = groups.providerStatus
  const { taskSource } = groups.sourceState
  const { jiraBoardViewMode, jiraSelectedBoard } = groups.jiraView
  return taskSource === 'linear' && linearConnected ? (
    <TaskPageLinearFilters groups={groups} />
  ) : taskSource === 'jira' &&
    jiraConnected &&
    !jiraBoardOwnsSurface(jiraSelectedBoard, jiraBoardViewMode) ? (
    <TaskPageJiraFilters groups={groups} />
  ) : taskSource === 'gitlab' ? (
    <TaskPageGitLabFilters groups={groups} />
  ) : (
    <TaskPageListBands groups={groups} />
  )
}

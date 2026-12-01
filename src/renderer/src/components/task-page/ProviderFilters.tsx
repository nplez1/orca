import type { TaskPageComposerActionsModel } from './use-task-page-composer-actions'
import { TaskPageLinearFilters } from './linear/Filters'
import { TaskPageJiraFilters } from './jira/Filters'
import { TaskPageGitLabFilters } from './gitlab/Filters'
import { TaskPageListBands } from './ListBands'
import { jiraBoardOwnsSurface } from '../task-page-jira-board-model'
export function TaskPageProviderFilters({
  model
}: {
  model: TaskPageComposerActionsModel
}): React.JSX.Element | null {
  const { linearConnected, jiraConnected, taskSource, jiraBoardViewMode, jiraSelectedBoard } = model
  return taskSource === 'linear' && linearConnected ? (
    <TaskPageLinearFilters model={model} />
  ) : taskSource === 'jira' &&
    jiraConnected &&
    !jiraBoardOwnsSurface(jiraSelectedBoard, jiraBoardViewMode) ? (
    <TaskPageJiraFilters model={model} />
  ) : taskSource === 'gitlab' ? (
    <TaskPageGitLabFilters model={model} />
  ) : (
    <TaskPageListBands model={model} />
  )
}

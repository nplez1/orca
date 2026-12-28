// The Agent Dashboard row.
import { defineFixture } from '../../../component-fixtures/component-fixture'
import AgentDashboardSidebarEntry from './AgentDashboardSidebarEntry'

export const closed = defineFixture({
  width: 260,
  render: () => <AgentDashboardSidebarEntry />
})

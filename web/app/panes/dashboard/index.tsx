import { Panel } from "../../ui/Panel.tsx";
import { EmptyState } from "../../ui/EmptyState.tsx";

export function DashboardPane() {
  return (
    <Panel title="Dashboard">
      <EmptyState title="Built in a later phase" />
    </Panel>
  );
}

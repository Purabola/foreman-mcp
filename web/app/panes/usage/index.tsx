import { Panel } from "../../ui/Panel.tsx";
import { EmptyState } from "../../ui/EmptyState.tsx";

export function UsagePane() {
  return (
    <Panel title="Usage">
      <EmptyState title="Built in a later phase" />
    </Panel>
  );
}

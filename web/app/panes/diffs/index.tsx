import { Panel } from "../../ui/Panel.tsx";
import { EmptyState } from "../../ui/EmptyState.tsx";

export function DiffsPane() {
  return (
    <Panel title="Diffs">
      <EmptyState title="Built in a later phase" />
    </Panel>
  );
}

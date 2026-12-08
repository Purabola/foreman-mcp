import { Panel } from "../../ui/Panel.tsx";
import { EmptyState } from "../../ui/EmptyState.tsx";

export function OpusPane() {
  return (
    <Panel title="Opus">
      <EmptyState title="Built in a later phase" />
    </Panel>
  );
}

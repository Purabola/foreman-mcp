import { Panel } from "../../ui/Panel.tsx";
import { EmptyState } from "../../ui/EmptyState.tsx";

export function TalkPane() {
  return (
    <Panel title="Talk">
      <EmptyState title="Built in a later phase" />
    </Panel>
  );
}

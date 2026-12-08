import { Panel } from "../../ui/Panel.tsx";
import { EmptyState } from "../../ui/EmptyState.tsx";

export interface BuildersPaneProps {
  /** Set on the #/p/<project>/builders/<taskId> route. */
  taskId?: string;
}

export function BuildersPane({ taskId }: BuildersPaneProps) {
  return (
    <Panel title={taskId === undefined ? "Builders" : `Builder ${taskId}`}>
      <EmptyState title="Built in a later phase" />
    </Panel>
  );
}

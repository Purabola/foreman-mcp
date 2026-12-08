import { BuilderDetail } from "./detail.tsx";
import { BuildersList } from "./list.tsx";
import "./builders.css";

export interface BuildersPaneProps {
  /** Set on the #/p/<project>/builders/<taskId> route. */
  taskId?: string;
}

/** Builders list, or one builder's detail page when the route names a task. */
export function BuildersPane({ taskId }: BuildersPaneProps) {
  if (taskId === undefined) return <BuildersList />;
  // Remount on a task change so the fetched detail and local state reset.
  return <BuilderDetail key={taskId} taskId={taskId} />;
}

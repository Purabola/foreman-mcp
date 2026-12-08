import type { ReactNode } from "react";

export interface EmptyStateProps {
  title: string;
  body?: string;
  children?: ReactNode;
}

/** Quiet centred message for a pane that has nothing to show yet. */
export function EmptyState({ title, body, children }: EmptyStateProps) {
  return (
    <div className="empty-state">
      <p className="empty-title">{title}</p>
      {body !== undefined && <p className="empty-body">{body}</p>}
      {children}
    </div>
  );
}

import type { ReactNode } from "react";

export interface PanelProps {
  title: string;
  /** Optional count shown after the title, e.g. a list length. */
  count?: number;
  /** Right-aligned slot in the header (buttons, stats, filters). */
  right?: ReactNode;
  children?: ReactNode;
  className?: string;
}

/** A hairline-bordered surface. The first panel inside a pane hosts the pane title. */
export function Panel({ title, count, right, children, className }: PanelProps) {
  return (
    <section className={className ? `panel ${className}` : "panel"}>
      <header className="panel-head">
        <h2 className="panel-title">{title}</h2>
        {count !== undefined && <span className="panel-count">{count}</span>}
        {right !== undefined && <div className="panel-right">{right}</div>}
      </header>
      <div className="panel-body">{children}</div>
    </section>
  );
}

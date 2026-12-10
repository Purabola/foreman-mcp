import { useId } from "react";
import type { ReactNode } from "react";

export interface PanelProps {
  title: string;
  /** Optional count shown after the title, e.g. a list length. */
  count?: number;
  /** Right-aligned slot in the header (buttons, stats, filters). */
  right?: ReactNode;
  children?: ReactNode;
  className?: string;
  /** Makes the title a link to this href (e.g. the pane a snapshot comes from). */
  titleHref?: string;
  /** Tooltip for the title link, e.g. "Open the Talk pane". */
  titleLinkHint?: string;
  /** Names the section by its title, so it is a labelled region landmark. */
  region?: boolean;
}

/** A hairline-bordered surface. The first panel inside a pane hosts the pane title. */
export function Panel({
  title,
  count,
  right,
  children,
  className,
  titleHref,
  titleLinkHint,
  region = false,
}: PanelProps) {
  const titleId = useId();
  return (
    <section
      className={className ? `panel ${className}` : "panel"}
      {...(region ? { "aria-labelledby": titleId } : {})}
    >
      <header className="panel-head">
        <h2 className="panel-title" id={titleId}>
          {titleHref === undefined ? (
            title
          ) : (
            <a
              className="panel-title-link"
              href={titleHref}
              {...(titleLinkHint === undefined ? {} : { title: titleLinkHint })}
            >
              {title}
            </a>
          )}
        </h2>
        {count !== undefined && <span className="panel-count">{count}</span>}
        {right !== undefined && <div className="panel-right">{right}</div>}
      </header>
      <div className="panel-body">{children}</div>
    </section>
  );
}

import { useId, useState } from "react";
import type { DiffLine, FileDiff } from "../../shared/types.ts";
import type { TagTone } from "./Tag.tsx";
import { Tag } from "./Tag.tsx";
import { Button } from "./Button.tsx";
import { IconChevron } from "./icons.tsx";
import "./DiffFile.css";

/** Files whose additions + deletions pass this start collapsed. */
export const LARGE_DIFF_LINES = 400;

const STATUS_TONE: Record<FileDiff["status"], TagTone> = {
  added: "ok",
  modified: "neutral",
  deleted: "err",
  renamed: "info",
};

const STATUS_LABEL: Record<FileDiff["status"], string> = {
  added: "ADDED",
  modified: "MODIFIED",
  deleted: "DELETED",
  renamed: "RENAMED",
};

export interface DiffFileProps {
  file: FileDiff;
  /** Overrides the default: open, unless the file is over LARGE_DIFF_LINES. */
  defaultOpen?: boolean;
}

function changedLines(file: FileDiff): number {
  return file.additions + file.deletions;
}

function mark(kind: DiffLine["kind"]): string {
  if (kind === "add") return "+";
  if (kind === "del") return "-";
  return " ";
}

function LineRow({ line }: { line: DiffLine }) {
  return (
    <div className={`diff-line diff-line-${line.kind}`}>
      <span className="diff-line-old">{line.oldNo ?? ""}</span>
      <span className="diff-line-new">{line.newNo ?? ""}</span>
      <span className="diff-line-code">
        <span className="diff-mark" aria-hidden="true">
          {mark(line.kind)}
        </span>
        <span className="diff-text">{line.text}</span>
      </span>
    </div>
  );
}

/**
 * One file of a task diff: a sticky header with the toggle, status, path and
 * counts, then the hunks. Text is rendered as text nodes only, never as HTML.
 * Long lines scroll sideways inside this card; the "wrap" toggle wraps them.
 */
export function DiffFile({ file, defaultOpen }: DiffFileProps) {
  const large = changedLines(file) > LARGE_DIFF_LINES;
  const [open, setOpen] = useState(defaultOpen ?? !large);
  const [wrap, setWrap] = useState(false);
  const bodyId = useId();
  const pathLabel =
    file.oldPath !== undefined && file.oldPath !== file.path
      ? `${file.oldPath} -> ${file.path}`
      : file.path;

  return (
    <article className="diff-file" id={bodyId}>
      <header className="diff-file-head">
        <button
          type="button"
          className="diff-file-toggle"
          aria-expanded={open}
          aria-controls={bodyId}
          aria-label={`${open ? "Hide" : "Show"} diff for ${pathLabel}`}
          onClick={() => setOpen((value) => !value)}
        >
          <IconChevron className={open ? "diff-chevron is-open" : "diff-chevron"} />
          <Tag tone={STATUS_TONE[file.status]}>{STATUS_LABEL[file.status]}</Tag>
          <span className="diff-file-path" title={pathLabel}>
            {pathLabel}
          </span>
          <span className="diff-file-counts">
            {!file.binary && (
              <>
                <span className="diff-add-count">+{file.additions}</span>
                <span className="diff-del-count">-{file.deletions}</span>
              </>
            )}
          </span>
        </button>
        {open && !file.binary && (
          <button
            type="button"
            className="diff-wrap-toggle"
            aria-pressed={wrap}
            title="Wrap long lines"
            onClick={() => setWrap((value) => !value)}
          >
            wrap
          </button>
        )}
      </header>

      {open ? (
        file.binary ? (
          <p className="diff-binary">Binary file, not shown</p>
        ) : (
          <div className="diff-file-body">
            <div className={wrap ? "diff-lines is-wrap" : "diff-lines"}>
              {file.hunks.map((hunk, hunkIndex) => (
                <div className="diff-hunk" key={`${hunk.header}:${hunkIndex}`}>
                  <div className="diff-hunk-head">{hunk.header}</div>
                  {hunk.lines.map((line, lineIndex) => (
                    <LineRow key={lineIndex} line={line} />
                  ))}
                </div>
              ))}
            </div>
          </div>
        )
      ) : large ? (
        <div className="diff-large">
          <span>Large diff, {changedLines(file)} lines</span>
          <Button size="sm" onClick={() => setOpen(true)}>
            Expand
          </Button>
        </div>
      ) : null}
    </article>
  );
}

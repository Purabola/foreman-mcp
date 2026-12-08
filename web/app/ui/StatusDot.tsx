import type { ActionStatus } from "../../shared/types.ts";

const DEFAULT_LABEL: Record<ActionStatus, string> = {
  running: "running",
  ok: "ok",
  error: "error",
  waiting: "waiting",
};

export interface StatusDotProps {
  status: ActionStatus;
  /** Accessible name. Defaults to the status word. */
  label?: string;
  className?: string;
}

/**
 * The status dot from the CLI transcript. Pulsing only while running, and
 * never under prefers-reduced-motion (handled in CSS). Always labelled.
 */
export function StatusDot({ status, label, className }: StatusDotProps) {
  return (
    <span
      className={`status-dot status-${status}${className ? ` ${className}` : ""}`}
      role="img"
      aria-label={label ?? DEFAULT_LABEL[status]}
    />
  );
}

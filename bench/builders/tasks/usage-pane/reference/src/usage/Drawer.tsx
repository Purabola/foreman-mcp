import { useEffect, useId, useRef } from "react";
import type { Run } from "../types";
import { fmtCost, fmtMinutes, fmtStarted, fmtTokens } from "./format";

export function Drawer({ run, onClose }: { run: Run; onClose: () => void }) {
  const titleId = useId();
  const closeRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    closeRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <aside className="usage-drawer" role="dialog" aria-labelledby={titleId} data-testid="run-drawer">
      <div className="usage-drawer__head">
        <h3 id={titleId} data-testid="drawer-title">
          {run.task}
        </h3>
        <button
          ref={closeRef}
          type="button"
          className="usage-drawer__close"
          data-testid="drawer-close"
          aria-label="Close details"
          onClick={onClose}
        >
          <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
            <path d="M3.5 3.5l9 9M12.5 3.5l-9 9" />
          </svg>
        </button>
      </div>
      <dl className="usage-drawer__list">
        <div>
          <dt>Model</dt>
          <dd data-testid="drawer-model">{run.model}</dd>
        </div>
        <div>
          <dt>Route</dt>
          <dd data-testid="drawer-route">{run.route}</dd>
        </div>
        <div>
          <dt>Status</dt>
          <dd data-testid="drawer-status">
            <span className="usage-status" data-status={run.status}>
              <i aria-hidden="true" />
              {run.status}
            </span>
          </dd>
        </div>
        <div>
          <dt>Started</dt>
          <dd data-testid="drawer-started">{fmtStarted(run.startedAt)}</dd>
        </div>
        <div>
          <dt>Minutes</dt>
          <dd data-testid="drawer-minutes" className="num">
            {fmtMinutes(run.minutes)}
          </dd>
        </div>
        <div>
          <dt>Tokens in</dt>
          <dd data-testid="drawer-tokens-in" className="num">
            {fmtTokens(run.tokensIn)}
          </dd>
        </div>
        <div>
          <dt>Tokens out</dt>
          <dd data-testid="drawer-tokens-out" className="num">
            {fmtTokens(run.tokensOut)}
          </dd>
        </div>
        <div>
          <dt>Cost (USD)</dt>
          <dd data-testid="drawer-cost" className="num">
            {fmtCost(run.costUsd)}
          </dd>
        </div>
      </dl>
      <p className="usage-drawer__hint">Esc closes this panel.</p>
    </aside>
  );
}

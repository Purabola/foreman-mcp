import type { OpusState } from "../../../shared/types.ts";
import { Tag } from "../../ui/Tag.tsx";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Compact k/M number for tokens. */
function formatCount(value: number): string {
  if (value < 1000) return String(value);
  if (value < 1_000_000) return `${(value / 1000).toFixed(1)}k`;
  return `${(value / 1_000_000).toFixed(2)}M`;
}

function two(value: number): string {
  return String(value).padStart(2, "0");
}

/** Dec 8 17:20, local time. */
function formatWhen(at: number): string {
  const date = new Date(at);
  return `${MONTHS[date.getMonth()] ?? ""} ${date.getDate()} ${two(date.getHours())}:${two(
    date.getMinutes(),
  )}`;
}

function TagList({ items }: { items: string[] }) {
  if (items.length === 0) return <span className="opus-context-empty-value">none</span>;
  return (
    <span className="opus-context-tags">
      {items.map((item) => (
        <Tag key={item}>{item}</Tag>
      ))}
    </span>
  );
}

export interface ContextPanelProps {
  opus: OpusState | undefined;
}

/**
 * Diagnostics for the Opus context window: the numbers the stream reports for
 * this process. It is a toggle in the pane toolbar, so it stays out of the way
 * of the conversation. Before the first model call the server has no context
 * to report and the panel says so.
 */
export function ContextPanel({ opus }: ContextPanelProps) {
  const context = opus?.context ?? null;

  if (context === null) {
    return (
      <section className="panel opus-context-panel" aria-label="Context diagnostics">
        <p className="opus-context-empty">Shown after the first reply.</p>
      </section>
    );
  }

  const percent =
    context.limit <= 0 ? 0 : Math.round(Math.min(1, context.used / context.limit) * 100);

  return (
    <section className="panel opus-context-panel" aria-label="Context diagnostics">
      <h3 className="opus-context-title">Context</h3>
      <dl className="opus-context-grid">
        <dt>Used</dt>
        <dd>
          <span className="opus-context-num">{formatCount(context.used)}</span> of{" "}
          <span className="opus-context-num">{formatCount(context.limit)}</span> tokens ·{" "}
          <span className="opus-context-num">{percent}%</span>
        </dd>

        <dt>Startup tokens</dt>
        <dd>
          {context.startupTokens === null ? (
            <span className="opus-context-empty-value">—</span>
          ) : (
            <span className="opus-context-num">{formatCount(context.startupTokens)}</span>
          )}
          <span className="opus-context-hint"> (first call of this process)</span>
        </dd>

        <dt>Compactions</dt>
        <dd>
          <span className="opus-context-num">{context.compactions}</span>
          {context.lastCompactAt === null ? (
            <span className="opus-context-hint"> · none yet</span>
          ) : (
            <span className="opus-context-hint"> · last {formatWhen(context.lastCompactAt)}</span>
          )}
        </dd>

        <dt>Model</dt>
        <dd className="opus-context-mono">{opus?.model ?? "—"}</dd>

        <dt>Effort</dt>
        <dd className="opus-context-mono">{opus?.effort ?? "—"}</dd>

        <dt>Permissions</dt>
        <dd className="opus-context-mono">
          {opus === undefined ? "—" : opus.permissionMode === "manual" ? "Ask" : "Auto"}
        </dd>

        <dt>Process</dt>
        <dd>
          {opus?.processAlive === true ? (
            <Tag tone="ok">alive</Tag>
          ) : (
            <Tag>not running</Tag>
          )}
        </dd>

        <dt>Skills</dt>
        <dd>
          <TagList items={context.skills} />
        </dd>

        <dt>MCP servers</dt>
        <dd>
          <TagList items={context.mcpServers} />
        </dd>

        <dt>Tools</dt>
        <dd>
          <span className="opus-context-num">{context.toolCount}</span>
        </dd>
      </dl>
    </section>
  );
}

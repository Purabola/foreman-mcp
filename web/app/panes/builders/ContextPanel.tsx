// Context diagnostics for one builder: how full the model window is, where it
// compacts, what the system prompt costs and how much the tool definitions add.
// Everything is measured by the server from OpenCode's session usage.
import type { BuilderContext } from "../../../shared/types.ts";
import { ContextMeter } from "../../ui/ContextMeter.tsx";
import { EmptyState } from "../../ui/EmptyState.tsx";
import { Panel } from "../../ui/Panel.tsx";
import { formatDuration, formatPercent, formatTokens } from "../usage/format.ts";

export interface ContextPanelProps {
  context: BuilderContext | undefined;
  /** Clock used for the "updated … ago" line. */
  now: number;
}

function share(tokens: number, used: number): string {
  if (used <= 0 || tokens <= 0) return formatPercent(0);
  const ratio = tokens / used;
  // A small part still deserves a number: 0.5% must not read as 0%.
  if (ratio < 0.01) return `${(ratio * 100).toFixed(1)}%`;
  return formatPercent(ratio);
}

export function ContextPanel({ context, now }: ContextPanelProps) {
  if (context === undefined) {
    return (
      <Panel title="Context">
        <EmptyState
          title="No context yet"
          body="Context is measured while the builder runs."
        />
      </Panel>
    );
  }

  const parts = [...context.system].sort((a, b) => b.tokens - a.tokens);
  const compactions =
    context.compactions === 1 ? "1 compaction" : `${context.compactions} compactions`;

  return (
    <Panel title="Context">
      <div className="ctx-panel">
        <ContextMeter used={context.used} limit={context.limit} marker={context.compactAt} />

        <dl className="ctx-facts">
          <div className="ctx-fact ctx-fact-wide">
            <dt>model</dt>
            <dd>{context.model}</dd>
          </div>
          <div className="ctx-fact">
            <dt>compactions</dt>
            <dd>{compactions}</dd>
          </div>
          <div className="ctx-fact">
            <dt>measured</dt>
            <dd>updated {formatDuration(now - context.measuredAt)} ago</dd>
          </div>
          {context.compactAt !== null && (
            <div className="ctx-fact">
              <dt>auto-compact</dt>
              <dd>{formatTokens(context.compactAt)} tok</dd>
            </div>
          )}
        </dl>

        <div className="ctx-table-wrap">
          <table className="ctx-table">
            <colgroup>
              <col />
              <col className="ctx-col-num" />
              <col className="ctx-col-share" />
            </colgroup>
            <thead>
              <tr>
                <th scope="col">part</th>
                <th scope="col" className="is-num">
                  tokens
                </th>
                <th scope="col" className="is-num">
                  share
                </th>
              </tr>
            </thead>
            <tbody>
              {parts.map((part) => (
                <tr key={part.label}>
                  <td className="ctx-cell-label" title={part.label}>
                    {part.label}
                  </td>
                  <td className="is-num">{formatTokens(part.tokens)}</td>
                  <td className="is-num">{share(part.tokens, context.used)}</td>
                </tr>
              ))}
              <tr className="ctx-tools-row">
                <td className="ctx-cell-label">Tool definitions</td>
                <td className="is-num">{formatTokens(context.toolsTokens)}</td>
                <td className="is-num">{share(context.toolsTokens, context.used)}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </Panel>
  );
}

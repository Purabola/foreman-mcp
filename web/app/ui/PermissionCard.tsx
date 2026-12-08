import { useState } from "react";
import type { PermissionRequest } from "../../shared/types.ts";
import { Button } from "./Button.tsx";

/** Lines of the request input shown before the block is clipped. */
const MAX_INPUT_LINES = 12;

function commandOf(input: unknown): string | null {
  if (input === null || typeof input !== "object" || !("command" in input)) return null;
  const command = (input as { command?: unknown }).command;
  return typeof command === "string" ? command : null;
}

/** The text of the request: the raw command for Bash, pretty JSON otherwise. */
function inputText(request: PermissionRequest): string {
  const command = request.tool === "Bash" ? commandOf(request.input) : null;
  if (command !== null) return command;
  try {
    const json = JSON.stringify(request.input, null, 2);
    return json === undefined ? String(request.input) : json;
  } catch {
    return String(request.input);
  }
}

function clipLines(text: string, maxLines: number): string {
  const lines = text.split(/\r?\n/);
  if (lines.length <= maxLines) return text;
  const hidden = lines.length - maxLines;
  return `${lines.slice(0, maxLines).join("\n")}\n… ${hidden} more ${hidden === 1 ? "line" : "lines"}`;
}

export interface PermissionCardProps {
  request: PermissionRequest;
  /** Allow or deny through the API. Rejects with the server's error text. */
  onResolve(allow: boolean): Promise<void>;
}

/**
 * One permission request from Opus: the tool, the command or input, the
 * description, and Allow / Deny. Both buttons are disabled while sending.
 */
export function PermissionCard({ request, onResolve }: PermissionCardProps) {
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const resolve = async (allow: boolean) => {
    if (sending) return;
    setSending(true);
    setError(null);
    try {
      await onResolve(allow);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setSending(false);
    }
  };

  return (
    <article className="permission-card">
      <header className="card-head">
        <span className="card-id">{request.tool}</span>
        <span className="card-title">wants to use a tool</span>
      </header>

      <pre className="card-code">{clipLines(inputText(request), MAX_INPUT_LINES)}</pre>

      {request.description !== undefined && (
        <p className="permission-description">{request.description}</p>
      )}

      <div className="card-actions">
        <Button
          variant="primary"
          size="sm"
          onClick={() => void resolve(true)}
          disabled={sending}
        >
          Allow
        </Button>
        <Button variant="danger" size="sm" onClick={() => void resolve(false)} disabled={sending}>
          Deny
        </Button>
      </div>

      {error !== null && (
        <p className="card-error" role="alert">
          {error}
        </p>
      )}
    </article>
  );
}

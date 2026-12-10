// Project rules: standing instructions every builder in this project gets in
// front of its task spec. The planner sets them with the `rules` tool; the
// user can read and edit them here. They live in <root>/.foreman/rules.md and
// come from GET /api/projects/:key/rules, fetched on mount, when the project
// changes and right after a save. They change rarely, so there is no polling.
import { useEffect, useId, useRef, useState } from "react";
import type { ProjectKey, RulesState } from "../../../shared/types.ts";
import { getRules, setRules } from "../../api.ts";
import { Button } from "../../ui/Button.tsx";
import { Panel } from "../../ui/Panel.tsx";
import { RichText } from "../opus/markdown.tsx";
import "../opus/opus.css";
import "./RulesPanel.css";

const MAX_BYTES = 16 * 1024;

function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

function updatedLabel(at: number): string {
  const when = new Date(at);
  const sameDay = new Date().toDateString() === when.toDateString();
  const time = when.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return sameDay ? `Updated ${time}` : `Updated ${when.toLocaleDateString([], { month: "short", day: "numeric" })}`;
}

function message(failure: unknown): string {
  return failure instanceof Error ? failure.message : String(failure);
}

export interface RulesPanelProps {
  project: ProjectKey;
}

export function RulesPanel({ project }: RulesPanelProps) {
  const [state, setState] = useState<RulesState | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const inputId = useId();
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const editButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    let alive = true;
    setState(null);
    setLoadError(null);
    setEditing(false);
    setSaved(false);
    setSaveError(null);
    getRules(project).then(
      (next) => {
        if (alive) setState(next);
      },
      (failure: unknown) => {
        if (alive) setLoadError(message(failure));
      },
    );
    return () => {
      alive = false;
    };
  }, [project]);

  useEffect(() => {
    if (editing) textareaRef.current?.focus();
  }, [editing]);

  const startEdit = () => {
    setDraft(state?.text ?? "");
    setSaveError(null);
    setSaved(false);
    setEditing(true);
  };

  const cancel = () => {
    setEditing(false);
    setSaveError(null);
    // Give focus back to the control that opened the editor.
    queueMicrotask(() => editButtonRef.current?.focus());
  };

  const bytes = byteLength(draft.trimEnd());
  const tooLong = bytes > MAX_BYTES;

  const save = async () => {
    if (saving || tooLong) return;
    setSaving(true);
    setSaveError(null);
    try {
      const next = await setRules(project, draft);
      setState(next);
      setEditing(false);
      setSaved(true);
      queueMicrotask(() => editButtonRef.current?.focus());
    } catch (failure) {
      setSaveError(message(failure));
    } finally {
      setSaving(false);
    }
  };

  const right = (
    <>
      {!editing && saved && (
        <span className="rules-saved" role="status">
          Saved
        </span>
      )}
      {!editing && state?.updatedAt != null && (
        <span className="rules-meta">{updatedLabel(state.updatedAt)}</span>
      )}
      {!editing && (
        // A plain <button> (same classes as Button) so it can hold a ref for focus return.
        <button
          ref={editButtonRef}
          type="button"
          className="btn btn-ghost btn-sm"
          onClick={startEdit}
          disabled={state === null}
        >
          {state?.text ? "Edit" : "Add rules"}
        </button>
      )}
    </>
  );

  let body;
  if (editing) {
    body = (
      <form
        className="rules-form"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <label className="rules-label" htmlFor={inputId}>
          Rules every builder in this project follows
        </label>
        <textarea
          id={inputId}
          ref={textareaRef}
          className="rules-input"
          rows={10}
          value={draft}
          spellCheck={false}
          aria-invalid={tooLong || saveError !== null}
          aria-describedby={`${inputId}-hint`}
          onChange={(event) => {
            setDraft(event.target.value);
            setSaveError(null);
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              cancel();
            } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
              event.preventDefault();
              void save();
            }
          }}
        />
        <div className="rules-foot">
          <span id={`${inputId}-hint`} className={tooLong ? "rules-hint rules-hint-over" : "rules-hint"}>
            {(bytes / 1024).toFixed(1)} of 16 KB{tooLong ? ": too long to save" : ""}. Esc cancels. Empty text removes
            the rules.
          </span>
          <div className="rules-actions">
            <Button size="sm" onClick={cancel} disabled={saving}>
              Cancel
            </Button>
            <Button size="sm" type="submit" variant="primary" disabled={saving || tooLong}>
              {saving ? "Saving…" : "Save"}
            </Button>
          </div>
        </div>
        {saveError !== null && (
          <p className="rules-error" role="alert">
            {saveError}
          </p>
        )}
      </form>
    );
  } else if (loadError !== null) {
    body = (
      <p className="rules-error" role="alert">
        Could not load the rules: {loadError}
      </p>
    );
  } else if (state === null) {
    body = <p className="rules-empty">Loading…</p>;
  } else if (!state.text) {
    body = (
      <p className="rules-empty">
        No project rules yet. The planner sets them with the <code>rules</code> tool, and every builder in this project
        gets them before its task.
      </p>
    );
  } else {
    body = (
      <div className="msg-body rules-text">
        <RichText text={state.text} />
      </div>
    );
  }

  return (
    <Panel title="Project rules" right={right} className="rules-panel" region>
      {body}
    </Panel>
  );
}

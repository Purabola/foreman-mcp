import { useEffect, useId, useRef, useState } from "react";
import type { OpusEffort, OpusPermissionMode, ProjectKey } from "../../../shared/types.ts";
import { OPUS_EFFORTS, OPUS_MODELS, OPUS_PERMISSION_MODES } from "../../../shared/types.ts";
import { setOpusSettings } from "../../api.ts";

const DEFAULT_MODEL = "claude-opus-5-5";
const NOTE_MS = 4000;
const PERMISSION_NOTE =
  "Auto: Claude Code's auto mode runs safe actions without asking and blocks risky ones. Ask: a card for every tool call outside the allow list.";

type Note = { tone: "ok" | "err"; text: string };

export interface SettingsPickersProps {
  project: ProjectKey;
  /** OpusState.model; null until a process has picked a model. */
  model: string | null;
  effort: OpusEffort;
  /** OpusState.permissionMode; "auto" when the state has none yet. */
  permissionMode: OpusPermissionMode;
}

function effortLabel(effort: OpusEffort): string {
  return effort.charAt(0).toUpperCase() + effort.slice(1);
}

function permissionLabel(mode: OpusPermissionMode): string {
  return mode === "manual" ? "Ask" : "Auto";
}

function messageOf(failure: unknown): string {
  return failure instanceof Error ? failure.message : String(failure);
}

/**
 * Model and effort for the next/current Opus process. A change saves at once
 * through the settings endpoint; both pickers stay disabled until it answers,
 * and the server's message (restart now or after the turn) sits under them for
 * a few seconds.
 */
export function SettingsPickers({ project, model, effort, permissionMode }: SettingsPickersProps) {
  const [saving, setSaving] = useState(false);
  const [note, setNote] = useState<Note | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const modelId = useId();
  const effortId = useId();
  const permissionId = useId();

  useEffect(() => {
    return () => {
      if (timer.current !== null) clearTimeout(timer.current);
    };
  }, []);

  const showNote = (next: Note) => {
    setNote(next);
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = setTimeout(() => setNote(null), NOTE_MS);
  };

  const save = async (settings: {
    model?: string;
    effort?: OpusEffort;
    permissionMode?: OpusPermissionMode;
  }) => {
    if (saving) return;
    setSaving(true);
    setNote(null);
    try {
      const result = await setOpusSettings(project, settings);
      showNote({ tone: "ok", text: result.message });
    } catch (failure) {
      showNote({ tone: "err", text: messageOf(failure) });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="opus-settings">
      <div className="opus-field">
        <label className="opus-field-label" htmlFor={modelId}>
          Model
        </label>
        <select
          id={modelId}
          className="opus-select"
          value={model ?? DEFAULT_MODEL}
          disabled={saving}
          onChange={(event) => void save({ model: event.target.value })}
        >
          {OPUS_MODELS.map((entry) => (
            <option key={entry.id} value={entry.id}>
              {entry.label}
            </option>
          ))}
        </select>
      </div>

      <div className="opus-field">
        <label className="opus-field-label" htmlFor={effortId}>
          Effort
        </label>
        <select
          id={effortId}
          className="opus-select"
          value={effort}
          disabled={saving}
          onChange={(event) => void save({ effort: event.target.value as OpusEffort })}
        >
          {OPUS_EFFORTS.map((level) => (
            <option key={level} value={level}>
              {effortLabel(level)}
            </option>
          ))}
        </select>
      </div>

      <div className="opus-field">
        <label className="opus-field-label" htmlFor={permissionId}>
          Permissions
        </label>
        <select
          id={permissionId}
          className="opus-select"
          value={permissionMode}
          title={PERMISSION_NOTE}
          disabled={saving}
          onChange={(event) =>
            void save({ permissionMode: event.target.value as OpusPermissionMode })
          }
        >
          {OPUS_PERMISSION_MODES.map((mode) => (
            <option key={mode} value={mode}>
              {permissionLabel(mode)}
            </option>
          ))}
        </select>
      </div>

      {note !== null && (
        <p
          className={`opus-settings-note is-${note.tone}`}
          role={note.tone === "err" ? "alert" : "status"}
        >
          {note.text}
        </p>
      )}
    </div>
  );
}

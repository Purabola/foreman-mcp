// Add project dialog. A native <dialog> opened with showModal: Esc closes it
// and the browser returns focus to the Add project button. Two modes:
// an existing folder, or a new project folder under a parent.
import { useEffect, useRef, useState } from "react";
import type { AddProjectRequest } from "../../shared/types.ts";
import { addProject, ApiError } from "../api.ts";
import { buildHash } from "../router.ts";
import { dispatch } from "../store.ts";
import { Button } from "./Button.tsx";
import { IconX } from "./icons.tsx";
import "./sidebar.css";

export const DEFAULT_PARENT = "~/Documents/Projects";

type AddMode = "existing" | "new";

export interface AddProjectDialogProps {
  open: boolean;
  onClose: () => void;
}

function normalizeParent(parent: string): string {
  const trimmed = parent.trim();
  if (trimmed.length === 0) return "";
  return trimmed.replace(/\/+$/, "");
}

export function AddProjectDialog({ open, onClose }: AddProjectDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [mode, setMode] = useState<AddMode>("existing");
  const [path, setPath] = useState("");
  const [name, setName] = useState("");
  const [parent, setParent] = useState(DEFAULT_PARENT);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [canInit, setCanInit] = useState(false);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog === null) return;
    const isOpen = dialog.hasAttribute("open");
    if (open && !isOpen) {
      // jsdom (tests) has HTMLDialogElement without showModal/close; fall back
      // to the open attribute there. Browsers always take the native path.
      if (typeof dialog.showModal === "function") dialog.showModal();
      else dialog.setAttribute("open", "");
    }
    if (!open && isOpen) {
      if (typeof dialog.close === "function") dialog.close();
      else dialog.removeAttribute("open");
    }
  }, [open]);

  const trimmedPath = path.trim();
  const trimmedName = name.trim();
  const valid = mode === "existing" ? trimmedPath.length > 0 : trimmedName.length > 0;
  const effectiveParent = normalizeParent(parent) || DEFAULT_PARENT;
  const createdPath = `${effectiveParent}/${trimmedName.length > 0 ? trimmedName : "<name>"}`;

  function switchMode(next: AddMode): void {
    setMode(next);
    setError(null);
    setCanInit(false);
  }

  function close(): void {
    setError(null);
    setCanInit(false);
    onClose();
  }

  async function send(init: boolean): Promise<void> {
    if (sending || !valid) return;
    const body: AddProjectRequest =
      mode === "existing"
        ? { mode: "existing", path: trimmedPath, ...(init ? { init: true } : {}) }
        : { mode: "new", parent: normalizeParent(parent) || undefined, name: trimmedName };
    setSending(true);
    setError(null);
    setCanInit(false);
    try {
      const project = await addProject(body);
      // Put the project in the store before the route names it, so App does
      // not see an unknown key and send the user elsewhere.
      dispatch({ type: "project", data: project });
      setPath("");
      setName("");
      setParent(DEFAULT_PARENT);
      close();
      window.location.hash = buildHash({ kind: "pane", project: project.key, pane: "dashboard" });
    } catch (caught) {
      if (mode === "existing" && caught instanceof ApiError && caught.status === 409) {
        setError(caught.message);
        setCanInit(true);
      } else {
        setError(caught instanceof Error ? caught.message : String(caught));
      }
    } finally {
      setSending(false);
    }
  }

  return (
    <dialog
      ref={dialogRef}
      className="dialog add-project"
      aria-labelledby="add-project-title"
      onClose={close}
    >
      <form
        className="add-project-form"
        onSubmit={(event) => {
          event.preventDefault();
          void send(false);
        }}
      >
        <header className="dialog-head">
          <h2 className="dialog-title" id="add-project-title">
            Add project
          </h2>
          <button type="button" className="icon-btn" aria-label="Close" onClick={close}>
            <IconX size={16} />
          </button>
        </header>

        <div className="seg" role="group" aria-label="Project source">
          <button
            type="button"
            className={`seg-btn${mode === "existing" ? " is-on" : ""}`}
            aria-pressed={mode === "existing"}
            onClick={() => switchMode("existing")}
          >
            Existing folder
          </button>
          <button
            type="button"
            className={`seg-btn${mode === "new" ? " is-on" : ""}`}
            aria-pressed={mode === "new"}
            onClick={() => switchMode("new")}
          >
            New project
          </button>
        </div>

        {mode === "existing" ? (
          <div className="dialog-fields">
            <label className="field-label" htmlFor="add-project-path">
              Folder path
            </label>
            <input
              id="add-project-path"
              className="field-input"
              value={path}
              placeholder="~/code/my-app"
              autoComplete="off"
              spellCheck={false}
              disabled={sending}
              onChange={(event) => setPath(event.target.value)}
            />
            <p className="field-help">
              A git repository with at least one commit. Foreman can set that up.
            </p>
          </div>
        ) : (
          <div className="dialog-fields">
            <label className="field-label" htmlFor="add-project-name">
              Project name
            </label>
            <input
              id="add-project-name"
              className="field-input"
              value={name}
              autoComplete="off"
              spellCheck={false}
              disabled={sending}
              onChange={(event) => setName(event.target.value)}
            />
            <label className="field-label" htmlFor="add-project-parent">
              Parent folder
            </label>
            <input
              id="add-project-parent"
              className="field-input"
              value={parent}
              autoComplete="off"
              spellCheck={false}
              disabled={sending}
              onChange={(event) => setParent(event.target.value)}
            />
            <p className="field-help">
              Creates <code className="field-code">{createdPath}</code>
            </p>
          </div>
        )}

        {error !== null && (
          <div className="dialog-error-block">
            <p className="dialog-error" role="alert">
              {error}
            </p>
            {canInit && (
              <Button
                variant="primary"
                size="sm"
                disabled={sending}
                onClick={() => void send(true)}
              >
                Initialize git and make a first commit
              </Button>
            )}
          </div>
        )}

        <footer className="dialog-foot">
          <Button variant="ghost" onClick={close}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" disabled={sending || !valid}>
            {sending ? "Adding…" : "Add project"}
          </Button>
        </footer>
      </form>
    </dialog>
  );
}

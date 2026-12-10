// The project picker at the top of the sidebar. One button shows the focused
// project; it opens a search field and a listbox of every project. Click a
// name (or press Enter) to switch to it; tick its box (or press Space in the
// list) to put it on screen beside the others, up to MAX_ON_SCREEN.
//
// Keys: in the search field, Up and Down move through the list, Enter
// switches, Escape closes. Tab moves into the list, where Up, Down, Home and
// End move, Enter switches, Space ticks, and typing goes back to the search.
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { KeyboardEvent, MouseEvent } from "react";
import type { Builder, Project } from "../../shared/types.ts";
import { MAX_ON_SCREEN, formatUsd, runningCount, summarize } from "../screen.ts";
import { IconCheck, IconChevron } from "./icons.tsx";

export interface ProjectPickerProps {
  /** Every project, in sidebar order. */
  projects: Project[];
  builders: Builder[];
  /** The focused project's key (the route's). */
  current: string | null;
  /** Keys on screen. */
  onScreen: readonly string[];
  onSwitch(key: string): void;
  onToggle(key: string): void;
}

/** The folder that holds a project's root: "/a/b/app" gives "b". */
export function parentFolder(root: string): string {
  const parts = root.replace(/\/+$/, "").split("/");
  return parts.length >= 2 && parts[parts.length - 2].length > 0 ? parts[parts.length - 2] : root;
}

/** Keys of projects whose name another project also has. */
function sharedNames(projects: readonly Project[]): Set<string> {
  const counts = new Map<string, number>();
  for (const project of projects) counts.set(project.name, (counts.get(project.name) ?? 0) + 1);
  return new Set(projects.filter((project) => (counts.get(project.name) ?? 0) > 1).map((project) => project.key));
}

/** The live line under the picked project's name. */
function LiveLine({ builders, project }: { builders: Builder[]; project: string }) {
  const summary = summarize(builders, project);
  const parts: Array<{ key: string; count?: number; text: string }> = [];
  if (summary.building > 0) parts.push({ key: "building", count: summary.building, text: "building" });
  if (summary.asking > 0) parts.push({ key: "asking", text: `${summary.asking} asking` });
  if (summary.review > 0) parts.push({ key: "review", text: `${summary.review} to review` });
  if (summary.queued > 0) parts.push({ key: "queued", text: `${summary.queued} queued` });
  if (summary.cost > 0) parts.push({ key: "cost", text: formatUsd(summary.cost) });
  return (
    <span className="picker-live">
      {parts.length === 0
        ? "idle"
        : parts.map((part, index) => (
            <span key={part.key}>
              {index > 0 && " · "}
              {part.count !== undefined && <b>{part.count}</b>}
              {part.count !== undefined ? ` ${part.text}` : part.text}
            </span>
          ))}
    </span>
  );
}

export function ProjectPicker({ projects, builders, current, onScreen, onSwitch, onToggle }: ProjectPickerProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const baseId = useId();
  const listId = `${baseId}-list`;
  const hintId = `${baseId}-hint`;
  const optionId = (key: string) => `${baseId}-opt-${key}`;

  const picked = projects.find((project) => project.key === current);
  const full = onScreen.length >= MAX_ON_SCREEN;

  // Two projects with one name show their parent folder too, and search
  // matches it, so they can be told apart.
  const shared = useMemo(() => sharedNames(projects), [projects]);

  const matches = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (needle.length === 0) return projects;
    return projects.filter((project) => {
      if (project.name.toLowerCase().includes(needle)) return true;
      return shared.has(project.key) && parentFolder(project.root).toLowerCase().includes(needle);
    });
  }, [projects, query, shared]);

  const activeProject = matches[Math.min(active, matches.length - 1)];
  const activeId = activeProject === undefined ? undefined : optionId(activeProject.key);

  // Open on the current project, with focus in the search field.
  useEffect(() => {
    if (!open) return;
    searchRef.current?.focus();
  }, [open]);

  // A click outside closes the list.
  useEffect(() => {
    if (!open) return;
    function onDown(event: globalThis.MouseEvent) {
      if (rootRef.current !== null && !rootRef.current.contains(event.target as Node)) setOpen(false);
    }
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  // Keep the active option in view.
  useEffect(() => {
    if (!open || activeId === undefined) return;
    document.getElementById(activeId)?.scrollIntoView?.({ block: "nearest" });
  }, [open, activeId]);

  function openList(): void {
    setQuery("");
    const index = projects.findIndex((project) => project.key === current);
    setActive(index === -1 ? 0 : index);
    setOpen(true);
  }

  function close(refocus: boolean): void {
    setOpen(false);
    setQuery("");
    if (refocus) buttonRef.current?.focus();
  }

  function choose(project: Project | undefined): void {
    if (project === undefined) return;
    onSwitch(project.key);
    close(true);
  }

  function tick(project: Project | undefined): void {
    if (project === undefined) return;
    const on = onScreen.includes(project.key);
    if (!on && full) return;
    if (on && onScreen.length <= 1) return;
    onToggle(project.key);
  }

  function move(next: number): void {
    if (matches.length === 0) return;
    setActive(Math.max(0, Math.min(matches.length - 1, next)));
  }

  function onSearchKey(event: KeyboardEvent<HTMLInputElement>): void {
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        move(active + 1);
        break;
      case "ArrowUp":
        event.preventDefault();
        move(active - 1);
        break;
      case "Enter":
        event.preventDefault();
        choose(activeProject);
        break;
      case "Escape":
        event.preventDefault();
        close(true);
        break;
    }
  }

  function onListKey(event: KeyboardEvent<HTMLUListElement>): void {
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        move(active + 1);
        return;
      case "ArrowUp":
        event.preventDefault();
        move(active - 1);
        return;
      case "Home":
        event.preventDefault();
        move(0);
        return;
      case "End":
        event.preventDefault();
        move(matches.length - 1);
        return;
      case "Enter":
        event.preventDefault();
        choose(activeProject);
        return;
      case " ":
        event.preventDefault();
        tick(activeProject);
        return;
      case "Escape":
        event.preventDefault();
        close(true);
        return;
      case "Backspace":
        event.preventDefault();
        setQuery((value) => value.slice(0, -1));
        setActive(0);
        searchRef.current?.focus();
        return;
    }
    // Type to search: a printable key goes to the search field.
    if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault();
      setQuery((value) => value + event.key);
      setActive(0);
      searchRef.current?.focus();
    }
  }

  function onOptionClick(event: MouseEvent<HTMLLIElement>, project: Project, index: number): void {
    setActive(index);
    const onBox = (event.target as HTMLElement).closest("[data-box]") !== null;
    if (onBox) tick(project);
    else choose(project);
  }

  return (
    <div
      className="picker"
      ref={rootRef}
      onBlur={(event) => {
        if (open && !event.currentTarget.contains(event.relatedTarget as Node | null)) close(false);
      }}
    >
      <button
        ref={buttonRef}
        type="button"
        className="picker-btn"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        onClick={() => (open ? close(false) : openList())}
        onKeyDown={(event) => {
          if (!open && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
            event.preventDefault();
            openList();
          }
        }}
      >
        <span className="picker-text">
          <span className="sr-only">Project: </span>
          <span className="picker-name">{picked?.name ?? "No project"}</span>{" "}
          {picked !== undefined && shared.has(picked.key) && (
            <span className="picker-branch picker-parent">in {parentFolder(picked.root)}</span>
          )}{" "}
          {picked !== undefined && <span className="picker-branch">{picked.branch ?? "detached"}</span>}
          {picked !== undefined && <LiveLine builders={builders} project={picked.key} />}
        </span>
        <IconChevron size={14} className={`picker-chev${open ? " is-open" : ""}`} />
      </button>

      {open && (
        <div
          className="picker-menu"
          onMouseDown={(event) => {
            // Keep focus where it is, so a click on an option does not blur
            // the picker (and close it) before the click lands.
            if (event.target !== searchRef.current) event.preventDefault();
          }}
        >
          <input
            ref={searchRef}
            className="picker-search"
            type="text"
            role="combobox"
            aria-label="Find a project"
            aria-expanded="true"
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={activeId}
            placeholder="Find a project…"
            autoComplete="off"
            spellCheck={false}
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setActive(0);
            }}
            onKeyDown={onSearchKey}
          />
          <div className="picker-grp" aria-hidden="true">
            <span>Projects</span>
            <span>side by side</span>
          </div>
          <ul
            ref={listRef}
            id={listId}
            className="picker-list"
            role="listbox"
            aria-label="Projects"
            tabIndex={0}
            aria-activedescendant={activeId}
            onKeyDown={onListKey}
          >
            {matches.map((project, index) => {
              const on = onScreen.includes(project.key);
              const isCurrent = project.key === current;
              const running = runningCount(builders, project.key);
              const blocked = (!on && full) || (on && onScreen.length <= 1);
              return (
                <li
                  key={project.key}
                  id={optionId(project.key)}
                  role="option"
                  aria-selected={isCurrent}
                  aria-checked={on}
                  aria-describedby={!on && full ? hintId : undefined}
                  title={project.root}
                  className={
                    "picker-item" +
                    (isCurrent ? " is-current" : "") +
                    (activeProject?.key === project.key ? " is-active" : "")
                  }
                  onMouseMove={() => {
                    if (active !== index) setActive(index);
                  }}
                  onClick={(event) => onOptionClick(event, project, index)}
                >
                  <span className="picker-item-name">
                    {project.name}
                    {shared.has(project.key) && (
                      <span className="picker-branch picker-item-parent"> in {parentFolder(project.root)}</span>
                    )}
                  </span>
                  <span className={`picker-item-meta${running > 0 ? " is-run" : ""}`}>
                    {running > 0 ? `${running} building` : "idle"}
                  </span>
                  <span
                    className={`picker-box${on ? " is-on" : ""}${blocked ? " is-blocked" : ""}`}
                    data-box=""
                    aria-hidden="true"
                    title={on ? "On screen" : full ? `${MAX_ON_SCREEN} on screen already` : "Put on screen"}
                  >
                    {on && <IconCheck size={12} />}
                  </span>
                </li>
              );
            })}
          </ul>
          {matches.length === 0 && <p className="picker-empty">No project matches “{query.trim()}”.</p>}
          <p className="picker-hint" id={hintId} aria-live="polite">
            {full
              ? `${MAX_ON_SCREEN} on screen, the most there is room for. Untick one to add another.`
              : "Click a name to switch. Tick the box to add it to the screen."}
          </p>
        </div>
      )}
    </div>
  );
}

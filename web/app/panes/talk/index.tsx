// The Talk pane: every action in the project as one transcript. A fetched
// window of history (300 actions, older pages on demand) plus the live store
// actions for the same project, filtered by actor and kind group.
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import type { Action, Actor } from "../../../shared/types.ts";
import { getActions } from "../../api.ts";
import { useRoute } from "../../router.ts";
import { useStore } from "../../store.ts";
import { ACTION_TAGS, ACTION_TONES, ActionRow } from "../../ui/ActionRow.tsx";
import { Button } from "../../ui/Button.tsx";
import { EmptyState } from "../../ui/EmptyState.tsx";
import { Panel } from "../../ui/Panel.tsx";
import { StatusDot } from "../../ui/StatusDot.tsx";
import { Tag } from "../../ui/Tag.tsx";
import {
  KIND_GROUPS,
  KIND_GROUP_LABEL,
  MESSAGE_KINDS,
  filterActions,
  groupActions,
  mergeActions,
  parseTalkFilters,
  talkFilterSearch,
} from "./talk-data.ts";
import type { KindGroup, TalkFilters } from "./talk-data.ts";
import "./talk.css";

const PAGE_SIZE = 300;
/** Spec bodies collapse after this many lines. */
const SPEC_LINES = 10;
/** Command output in Talk: three lines, enough for a test summary. */
const COMMAND_LINES = 3;
/** Distance from the bottom that still counts as "at the bottom". */
const STICK_PX = 48;

// ── formatting ──

const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function two(value: number): string {
  return String(value).padStart(2, "0");
}

function clock(at: number): string {
  const date = new Date(at);
  return `${two(date.getHours())}:${two(date.getMinutes())}`;
}

function actorName(actor: Actor): string {
  if (actor === "you" || actor === "opus" || actor === "foreman") return actor;
  return `builder ${actor.slice("builder:".length)}`;
}

/** The builder id without its prefix, for the " -> tm3" part of a message head. */
function shortActor(actor: Actor): string {
  return actor.startsWith("builder:") ? actor.slice("builder:".length) : actor;
}

function dayLabel(day: string): string {
  const [year, month, date] = day.split("-").map(Number);
  const value = new Date(year, month - 1, date);
  return `${DAY_NAMES[value.getDay()]} ${value.getDate()} ${MONTH_NAMES[value.getMonth()]} ${value.getFullYear()}`;
}

// ── one conversation message ──

export interface TalkMessageProps {
  action: Action;
  /**
   * A short, read-only form for snapshots (the Dashboard): the first lines of
   * the body only, clamped by CSS, and no "show more".
   */
  compact?: boolean;
}

/** Lines of body a compact message keeps before the CSS clamp. */
const COMPACT_LINES = 3;

export function TalkMessage({ action, compact = false }: TalkMessageProps) {
  const [expanded, setExpanded] = useState(false);
  const body =
    action.output !== undefined && action.output.length > 0
      ? `${action.title}\n${action.output}`
      : action.title;
  const lines = body.split("\n");
  const collapsible = !compact && action.kind === "spec" && lines.length > SPEC_LINES;
  const visible = compact
    ? lines.slice(0, COMPACT_LINES).join("\n")
    : collapsible && !expanded
      ? lines.slice(0, SPEC_LINES).join("\n")
      : body;

  // " -> tm3" comes from the target; a spec that carries only a task id still
  // reads as a task-level message.
  const fromTask: Actor | undefined =
    action.task === undefined ? undefined : `builder:${action.task}`;
  const destination = action.target ?? (fromTask === action.actor ? undefined : fromTask);

  return (
    <article className={compact ? "talk-msg talk-msg-compact" : "talk-msg"}>
      <header className="talk-msg-head">
        {action.status !== "ok" && <StatusDot status={action.status} />}
        <span className="talk-msg-from">{actorName(action.actor)}</span>
        {destination !== undefined && (
          <>
            <span aria-hidden="true">-&gt;</span>
            <span className="talk-msg-to">{shortActor(destination)}</span>
          </>
        )}
        <span className="talk-sep" aria-hidden="true">
          ·
        </span>
        <Tag tone={ACTION_TONES[action.kind]}>{ACTION_TAGS[action.kind]}</Tag>
        <span className="talk-sep" aria-hidden="true">
          ·
        </span>
        <time className="talk-msg-time" dateTime={new Date(action.at).toISOString()}>
          {clock(action.at)}
        </time>
      </header>
      <p className="talk-msg-body">{visible}</p>
      {collapsible && (
        <button
          type="button"
          className="talk-msg-more"
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? "show less" : "show more"}
        </button>
      )}
    </article>
  );
}

// ── filter bar ──

interface ChipProps {
  active: boolean;
  label: string;
  title?: string;
  onClick: () => void;
}

function Chip({ active, label, title, onClick }: ChipProps) {
  return (
    <button
      type="button"
      className="talk-chip"
      aria-pressed={active}
      {...(title === undefined ? {} : { title })}
      onClick={onClick}
    >
      {label}
    </button>
  );
}

interface FilterBarProps {
  filters: TalkFilters;
  builderIds: string[];
  titleOf: (id: string) => string | undefined;
  onActor: (actor: Actor | null) => void;
  onToggleGroup: (group: KindGroup) => void;
}

function FilterBar({ filters, builderIds, titleOf, onActor, onToggleGroup }: FilterBarProps) {
  return (
    <div className="talk-filters">
      <div className="talk-filter-row" role="group" aria-label="Actor">
        <span className="talk-filter-label">Actor</span>
        <Chip active={filters.actor === null} label="All" onClick={() => onActor(null)} />
        <Chip active={filters.actor === "you"} label="You" onClick={() => onActor("you")} />
        <Chip active={filters.actor === "opus"} label="Opus" onClick={() => onActor("opus")} />
        <Chip
          active={filters.actor === "foreman"}
          label="Foreman"
          onClick={() => onActor("foreman")}
        />
        {builderIds.map((id) => (
          <Chip
            key={id}
            active={filters.actor === `builder:${id}`}
            label={id}
            title={titleOf(id)}
            onClick={() => onActor(`builder:${id}`)}
          />
        ))}
      </div>
      <div className="talk-filter-row" role="group" aria-label="Kind">
        <span className="talk-filter-label">Kind</span>
        {KIND_GROUPS.map((group) => (
          <Chip
            key={group}
            active={filters.groups.includes(group)}
            label={KIND_GROUP_LABEL[group]}
            onClick={() => onToggleGroup(group)}
          />
        ))}
      </div>
    </div>
  );
}

// ── the pane ──

export function TalkPane() {
  const route = useRoute();
  const snapshot = useStore((state) => state.snapshot);
  const projects = snapshot?.projects ?? [];
  const routedKey = route.kind === "pane" || route.kind === "builder" ? route.project : null;
  const project =
    routedKey !== null && projects.some((candidate) => candidate.key === routedKey)
      ? routedKey
      : (projects[0]?.key ?? null);

  const live = useStore((state) => (project === null ? undefined : state.actions[project]));
  const sampleMode = useMemo(() => new URLSearchParams(window.location.search).has("sample"), []);

  const [filters, setFilters] = useState<TalkFilters>(() => parseTalkFilters(window.location.search));
  const [history, setHistory] = useState<Action[]>([]);
  const [loading, setLoading] = useState(false);
  const [atStart, setAtStart] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // First page of actions, or the sample store, for this project.
  useEffect(() => {
    setHistory([]);
    setError(null);
    setAtStart(true);
    if (project === null || sampleMode) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    getActions({ project, limit: PAGE_SIZE })
      .then((page) => {
        if (cancelled) return;
        setHistory(page);
        setAtStart(page.length < PAGE_SIZE);
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        setError(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [project, sampleMode]);

  // The event stream reopened after a drop: fetch the newest page again and
  // merge it in, so what happened meanwhile shows. No remount and no reset:
  // older pages already loaded, the filters and the scroll position stay.
  const reconnects = useStore((state) => state.reconnects);
  const seenReconnects = useRef(reconnects);
  useEffect(() => {
    if (seenReconnects.current === reconnects) return;
    seenReconnects.current = reconnects;
    if (project === null || sampleMode) return;
    const key = project;
    let cancelled = false;
    getActions({ project: key, limit: PAGE_SIZE })
      .then((page) => {
        if (!cancelled) setHistory((previous) => mergeActions(previous, page));
      })
      .catch((cause: unknown) => {
        if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause));
      });
    return () => {
      cancelled = true;
    };
  }, [reconnects, project, sampleMode]);

  const all = useMemo(
    () =>
      mergeActions(
        project === null ? [] : history.filter((item) => item.project === project),
        live ?? [],
      ),
    [history, live, project],
  );
  const filtered = useMemo(() => filterActions(all, filters), [all, filters]);
  const groups = useMemo(() => groupActions(filtered), [filtered]);

  const builderIds = useMemo(() => {
    const ids: string[] = [];
    for (const item of all) {
      if (item.actor.startsWith("builder:")) {
        const id = item.actor.slice("builder:".length);
        if (!ids.includes(id)) ids.push(id);
      }
    }
    return ids;
  }, [all]);

  const titles = useMemo(() => {
    const map = new Map<string, string>();
    for (const builder of snapshot?.builders ?? []) map.set(builder.id, builder.title);
    return map;
  }, [snapshot]);

  // ── filters written back to the URL so a view can be linked ──

  const updateFilters = (next: TalkFilters) => {
    setFilters(next);
    if (typeof window === "undefined") return;
    const params = new URLSearchParams(window.location.search);
    params.delete("actor");
    params.delete("kinds");
    const own = new URLSearchParams(talkFilterSearch(next));
    for (const [key, value] of own) params.set(key, value);
    const search = params.toString();
    const url = `${window.location.pathname}${search.length > 0 ? `?${search}` : ""}${window.location.hash}`;
    window.history.replaceState(null, "", url);
  };

  const onActor = (actor: Actor | null) => updateFilters({ ...filters, actor });

  const onToggleGroup = (group: KindGroup) => {
    const groupsNext = filters.groups.includes(group)
      ? filters.groups.filter((value) => value !== group)
      : [...filters.groups, group];
    updateFilters({ ...filters, groups: groupsNext });
  };

  // ── older pages ──

  const projectRef = useRef(project);
  projectRef.current = project;

  const loadOlder = () => {
    if (project === null || sampleMode || loading) return;
    const oldest = all[0];
    if (oldest === undefined) return;
    const key = project;
    setLoading(true);
    setError(null);
    getActions({ project: key, limit: PAGE_SIZE, before: oldest.at })
      .then((page) => {
        if (projectRef.current !== key) return;
        setHistory((previous) => mergeActions(previous, page));
        setAtStart(page.length < PAGE_SIZE);
      })
      .catch((cause: unknown) => {
        if (projectRef.current !== key) return;
        setError(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => {
        if (projectRef.current === key) setLoading(false);
      });
  };

  // ── follow the bottom, count what arrives while scrolled up ──

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const stickRef = useRef(true);
  const lastAtRef = useRef<number | null>(null);
  const [newCount, setNewCount] = useState(0);

  const last = all.length > 0 ? all[all.length - 1] : undefined;
  const lastAt = last?.at ?? null;
  const lastId = last?.id ?? null;

  const scrollToBottom = () => {
    const element = scrollRef.current;
    if (element !== null) element.scrollTop = element.scrollHeight;
    stickRef.current = true;
    setNewCount(0);
  };

  const onScroll = () => {
    const element = scrollRef.current;
    if (element === null) return;
    const distance = element.scrollHeight - element.scrollTop - element.clientHeight;
    stickRef.current = distance < STICK_PX;
    if (stickRef.current) setNewCount(0);
  };

  useEffect(() => {
    stickRef.current = true;
    lastAtRef.current = null;
    setNewCount(0);
  }, [project]);

  useEffect(() => {
    const previous = lastAtRef.current;
    if (lastAt !== null && previous !== null && lastAt > previous && !stickRef.current) {
      const arrived = all.filter((item) => item.at > previous).length;
      if (arrived > 0) setNewCount((count) => count + arrived);
    }
    lastAtRef.current = lastAt;
  }, [lastAt, all]);

  useEffect(() => {
    if (!stickRef.current) return;
    const element = scrollRef.current;
    if (element !== null) element.scrollTop = element.scrollHeight;
  }, [lastId, filtered.length]);

  // ── what the scroll area shows ──

  const titleOf = (id: string) => titles.get(id);

  let body: ReactNode;
  if (project === null) {
    body = (
      <EmptyState
        title="No project selected."
        body="Pick a project in the sidebar to see what happened in it."
      />
    );
  } else if (all.length === 0 && loading) {
    body = (
      <EmptyState
        title="Loading actions"
        body="Fetching the last 300 actions for this project."
      />
    );
  } else if (all.length === 0) {
    body = (
      <EmptyState
        title="No actions yet."
        body="Specs, questions, commands and file edits appear here as Opus and builders work."
      />
    );
  } else if (filtered.length === 0) {
    body = (
      <EmptyState
        title="Nothing matches these filters."
        body="Actions exist for this project, but the actor or kind filters hide all of them."
      />
    );
  } else {
    body = groups.map((group, index) => {
      const previous = index > 0 ? groups[index - 1] : undefined;
      const showDay = previous === undefined || previous.day !== group.day;
      const groupTitle = group.actor.startsWith("builder:")
        ? titleOf(group.actor.slice("builder:".length))
        : undefined;
      // A group of only message blocks needs no actor head: every message head
      // already names its actor and target.
      const showHead = group.items.some((item) => !MESSAGE_KINDS.has(item.kind));
      return (
        <Fragment key={group.items[0].id}>
          {showDay && (
            <div className="talk-day">
              <span>{dayLabel(group.day)}</span>
            </div>
          )}
          <div className="talk-group">
            {showHead && (
              <div className="talk-group-head">
                <span className="talk-actor" {...(groupTitle === undefined ? {} : { title: groupTitle })}>
                  {actorName(group.actor)}
                </span>
              </div>
            )}
            <div className="talk-group-body">
              {group.items.map((item) =>
                MESSAGE_KINDS.has(item.kind) ? (
                  <TalkMessage key={item.id} action={item} />
                ) : (
                  <ActionRow
                    key={item.id}
                    action={item}
                    maxLines={item.kind === "command" ? COMMAND_LINES : 8}
                    showActor={false}
                  />
                ),
              )}
            </div>
          </div>
        </Fragment>
      );
    });
  }

  return (
    <Panel className="talk-pane" title="Talk" count={project === null ? undefined : filtered.length}>
      <FilterBar
        filters={filters}
        builderIds={builderIds}
        titleOf={titleOf}
        onActor={onActor}
        onToggleGroup={onToggleGroup}
      />
      <div className="talk-scroll-wrap">
        <div
          className="talk-scroll"
          role="region"
          aria-label="Action timeline"
          tabIndex={0}
          ref={scrollRef}
          onScroll={onScroll}
        >
          {!sampleMode && !atStart && (
            <div className="talk-older">
              <Button size="sm" onClick={loadOlder} disabled={loading}>
                Load older
              </Button>
              {loading && <span className="talk-note">loading</span>}
            </div>
          )}
          {error !== null && <p className="talk-error">{`Could not load actions: ${error}`}</p>}
          {body}
        </div>
        {newCount > 0 && (
          <Button
            variant="primary"
            size="sm"
            className="talk-new"
            aria-label={`${newCount} new actions`}
            onClick={scrollToBottom}
          >
            {`${newCount} new`}
          </Button>
        )}
      </div>
    </Panel>
  );
}

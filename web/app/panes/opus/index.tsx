import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { DragEvent } from "react";
import type { Action, OpusSessionInfo, OpusState, PermissionRequest, Project } from "../../../shared/types.ts";
import {
  getActions,
  getOpusSessions,
  interruptOpus,
  messageOpus,
  newOpusSession,
  resolvePermission,
  uploadFile,
} from "../../api.ts";
import { useRoute } from "../../router.ts";
import { useStore } from "../../store.ts";
import { ActionRow, LiveStatusLine, useLiveNow } from "../../ui/ActionRow.tsx";
import { Button } from "../../ui/Button.tsx";
import { EmptyState } from "../../ui/EmptyState.tsx";
import { OpusStrip } from "../../ui/OpusStrip.tsx";
import { Panel } from "../../ui/Panel.tsx";
import { PermissionCard } from "../../ui/PermissionCard.tsx";
import { Tag } from "../../ui/Tag.tsx";
import { IconChevron, IconFile } from "../../ui/icons.tsx";
import { Composer } from "./Composer.tsx";
import type { ComposerHandle } from "./Composer.tsx";
import { ContextPanel } from "./ContextPanel.tsx";
import { RichText } from "./markdown.tsx";
import { SettingsPickers } from "./SettingsPickers.tsx";
import { conversationActions, groupTimeline, isTurnRunning, mergeActions } from "./timeline.ts";
import "./opus.css";

const HISTORY_LIMIT = 300;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** The project with the most recent activity, for when the URL names none. */
function newestProject(projects: Project[]): Project | undefined {
  let newest: Project | undefined;
  for (const project of projects) {
    if (newest === undefined || (project.lastActivityAt ?? 0) > (newest.lastActivityAt ?? 0)) {
      newest = project;
    }
  }
  return newest;
}

/** The ?sample mode never touches the network. */
function isSampleMode(): boolean {
  return typeof window !== "undefined" && new URLSearchParams(window.location.search).has("sample");
}

function messageOf(failure: unknown): string {
  return failure instanceof Error ? failure.message : String(failure);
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

function clipTitle(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= 90 ? flat : `${flat.slice(0, 87)}…`;
}

/** In sample mode there is no server, so the session list comes from the state. */
function sessionsFromState(
  opus: OpusState | undefined,
  actions: Action[],
  snapshotAt: number,
): OpusSessionInfo[] {
  if (opus === undefined || opus.sessionId === null) return [];
  const first = actions.find((action) => action.actor === "you" && action.kind === "message");
  return [
    {
      id: opus.sessionId,
      project: opus.project,
      startedAt: first?.at ?? opus.since,
      lastAt: snapshotAt,
      firstMessage: first === undefined ? "No messages yet" : clipTitle(first.title),
      current: true,
    },
  ];
}

interface SessionsMenuProps {
  sessions: OpusSessionInfo[];
  error: string | null;
}

function SessionsMenu({ sessions, error }: SessionsMenuProps) {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  return (
    <div className="sessions">
      <Button
        size="sm"
        aria-expanded={open}
        aria-haspopup="true"
        onClick={() => setOpen((value) => !value)}
      >
        Sessions
        <span className="sessions-count">{sessions.length}</span>
      </Button>

      {open && (
        <div className="sessions-menu">
          {error !== null ? (
            <p className="sessions-note" role="alert">
              Could not load sessions: {error}
            </p>
          ) : sessions.length === 0 ? (
            <p className="sessions-note">No sessions yet. Sending a message starts one.</p>
          ) : (
            <ul className="sessions-list">
              {sessions.map((session) => (
                <li key={session.id} className="sessions-item">
                  <span className="sessions-when">{formatWhen(session.startedAt)}</span>
                  <span className="sessions-first" title={session.firstMessage}>
                    {session.firstMessage}
                  </span>
                  {session.current && <Tag tone="accent">current</Tag>}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

/** Several finished thoughts in a row become one row that expands. */
function formatThoughtSpan(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${two(seconds % 60)}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${two(minutes % 60)}m`;
}

interface ThoughtGroupProps {
  actions: Action[];
}

/**
 * A run of consecutive finished thoughts, with nothing visible between them,
 * as one "6 thoughts · 16s" row. It expands to the individual thought rows.
 */
function ThoughtGroup({ actions }: ThoughtGroupProps) {
  const [open, setOpen] = useState(false);
  const total = actions.reduce((sum, action) => sum + (action.durationMs ?? 0), 0);
  const label = `${actions.length} thoughts · ${formatThoughtSpan(total)}`;

  return (
    <div className="thought-group">
      <button
        type="button"
        className="thought-group-head"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <span className={open ? "thought-group-chevron is-open" : "thought-group-chevron"}>
          <IconChevron size={12} />
        </span>
        <Tag tone="neutral">THINK</Tag>
        <span className="thought-group-label">{label}</span>
      </button>

      {open && (
        <div className="thought-group-body">
          {actions.map((action) => (
            <ActionRow key={action.id} action={action} />
          ))}
        </div>
      )}
    </div>
  );
}

interface ToolGroupProps {
  actions: Action[];
  /** Open while this turn is running; collapses when the turn ends. */
  autoOpen: boolean;
}

/** One run of tool rows between two messages, behind a collapsible line. */
function ToolGroup({ actions, autoOpen }: ToolGroupProps) {
  const [open, setOpen] = useState(autoOpen);
  const [lastAuto, setLastAuto] = useState(autoOpen);

  if (autoOpen !== lastAuto) {
    setLastAuto(autoOpen);
    setOpen(autoOpen);
  }

  const count = actions.length;

  return (
    <div className="tool-group">
      <button
        type="button"
        className="tool-group-head"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <span className={open ? "tool-group-chevron is-open" : "tool-group-chevron"}>
          <IconChevron size={12} />
        </span>
        <span className="tool-group-label">
          {count} tool {count === 1 ? "call" : "calls"}
        </span>
      </button>

      {open && (
        <div className="tool-group-body">
          {actions.map((action) => (
            <ActionRow
              key={action.id}
              action={action}
              maxLines={4}
              showActor={action.actor !== "opus"}
            />
          ))}
        </div>
      )}
    </div>
  );
}

/** A you-message stores its attachment names one per line in `output`. */
function attachmentNames(action: Action): string[] {
  if (action.output === undefined) return [];
  return action.output
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function MessageAttachments({ names }: { names: string[] }) {
  if (names.length === 0) return null;
  return (
    <ul className="msg-attachments" aria-label="Attachments">
      {names.map((name, index) => (
        <li key={`${name}-${index}`} className="msg-attachment">
          <IconFile size={12} />
          <span>{name}</span>
        </li>
      ))}
    </ul>
  );
}

/**
 * An Opus message renders its full text: the action carries the whole block in
 * `output` and a short one-line label in `title` (parse/claude.ts). A session
 * file written before that change carries only the text after the first line
 * in `output`, so a title that the output does not start with still leads.
 */
function messageText(action: Action): string {
  const output = action.output;
  if (output === undefined || output.length === 0) return action.title;

  const label = action.title.trim().replace(/…$/, "").trim();
  const whole = output.trimStart();
  if (label.length > 0 && !whole.startsWith(label)) return `${action.title}\n\n${output}`;
  return output;
}

function OpusMessage({ action }: { action: Action }) {
  return (
    <div className="msg msg-opus">
      <div className="msg-body">
        <RichText text={messageText(action)} />
      </div>
    </div>
  );
}

interface OpusViewProps {
  project: Project;
  opus: OpusState | undefined;
  permissions: PermissionRequest[];
  /** Every store action for this project; builder rows are dropped here. */
  actions: Action[];
  streamText: string;
  snapshotAt: number;
}

function OpusView({ project, opus, permissions, actions, streamText, snapshotAt }: OpusViewProps) {
  const key = project.key;
  const sample = isSampleMode();

  const [history, setHistory] = useState<Action[]>([]);
  const [sessions, setSessions] = useState<OpusSessionInfo[]>([]);
  const [sessionsError, setSessionsError] = useState<string | null>(null);
  const [sessionsRev, setSessionsRev] = useState(0);
  const [confirmNew, setConfirmNew] = useState(false);
  const [busy, setBusy] = useState<"new" | "interrupt" | null>(null);
  const [opError, setOpError] = useState<string | null>(null);
  const [showContext, setShowContext] = useState(false);
  const [dropActive, setDropActive] = useState(false);

  const composerRef = useRef<ComposerHandle | null>(null);
  const dragDepth = useRef(0);
  const threadRef = useRef<HTMLDivElement | null>(null);
  const [pinned, setPinned] = useState(true);
  // The sample store uses synthetic ids, so its rows cannot be classified as
  // this server's sessions; start with the log rows on there.
  const [includeLog, setIncludeLog] = useState(sample);

  const timeline = useMemo(
    () => conversationActions(mergeActions(history, actions), includeLog),
    [history, actions, includeLog],
  );

  // History for this project, fetched once when the pane opens.
  useEffect(() => {
    setHistory([]);
    if (isSampleMode()) return;
    let cancelled = false;
    Promise.all([
      getActions({ project: key, actor: "opus", limit: HISTORY_LIMIT }),
      getActions({ project: key, actor: "you", limit: HISTORY_LIMIT }),
    ])
      .then(([opusHistory, youHistory]) => {
        if (!cancelled) setHistory([...opusHistory, ...youHistory]);
      })
      .catch(() => {
        // History is best effort; the live stream still renders.
      });
    return () => {
      cancelled = true;
    };
  }, [key]);

  // The session list comes from the server; sample mode derives it from state.
  useEffect(() => {
    if (sample) return;
    let cancelled = false;
    setSessionsError(null);
    getOpusSessions(key)
      .then((list) => {
        if (!cancelled) setSessions(list);
      })
      .catch((failure: unknown) => {
        if (cancelled) return;
        setSessions([]);
        setSessionsError(messageOf(failure));
      });
    return () => {
      cancelled = true;
    };
  }, [key, sessionsRev, sample]);

  const sampleSessions = useMemo(
    () => (sample ? sessionsFromState(opus, timeline, snapshotAt) : []),
    [sample, opus, timeline, snapshotAt],
  );
  const sessionList = sample ? sampleSessions : sessions;

  const running = isTurnRunning(opus);
  const phase = opus?.phase ?? "offline";
  const streaming = running ? streamText : "";
  const live = opus?.live ?? null;
  const liveNow = useLiveNow(live !== null);
  const blocks = groupTimeline(timeline);
  const lastYou = blocks.findLastIndex((block) => block.kind === "you");
  const offline = phase === "offline";

  const contentKey = `${timeline.length}:${streaming.length}:${permissions.length}:${live?.phase ?? ""}:${live?.title ?? ""}`;

  useLayoutEffect(() => {
    if (!pinned) return;
    const thread = threadRef.current;
    if (thread !== null) thread.scrollTop = thread.scrollHeight;
  }, [contentKey, pinned]);

  useEffect(() => {
    setPinned(true);
    setConfirmNew(false);
    setOpError(null);
    setShowContext(false);
    setDropActive(false);
    dragDepth.current = 0;
  }, [key]);

  const onScroll = () => {
    const thread = threadRef.current;
    if (thread === null) return;
    const atBottom = thread.scrollHeight - thread.scrollTop - thread.clientHeight < 32;
    setPinned(atBottom);
  };

  const jumpToLatest = () => {
    setPinned(true);
    const thread = threadRef.current;
    if (thread !== null) thread.scrollTop = thread.scrollHeight;
  };

  const send = async (text: string, attachmentIds: string[]): Promise<void> => {
    await messageOpus(key, text, attachmentIds);
    setPinned(true);
  };

  const hasFiles = (event: DragEvent<HTMLElement>): boolean =>
    Array.from(event.dataTransfer.types).includes("Files");

  const onDragEnter = (event: DragEvent<HTMLElement>) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    dragDepth.current += 1;
    setDropActive(true);
  };

  const onDragOver = (event: DragEvent<HTMLElement>) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  };

  const onDragLeave = () => {
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDropActive(false);
  };

  const onDrop = (event: DragEvent<HTMLElement>) => {
    dragDepth.current = 0;
    setDropActive(false);
    const files = Array.from(event.dataTransfer.files);
    if (files.length === 0) return;
    event.preventDefault();
    composerRef.current?.addFiles(files);
  };

  const interrupt = async () => {
    if (busy !== null) return;
    setBusy("interrupt");
    setOpError(null);
    try {
      await interruptOpus(key);
    } catch (failure) {
      setOpError(messageOf(failure));
    } finally {
      setBusy(null);
    }
  };

  const startNew = async () => {
    if (busy !== null) return;
    setBusy("new");
    setOpError(null);
    try {
      await newOpusSession(key);
      setConfirmNew(false);
      setSessionsRev((value) => value + 1);
    } catch (failure) {
      setOpError(messageOf(failure));
    } finally {
      setBusy(null);
    }
  };

  const placeholder = offline
    ? `Message Opus to start a session in ${project.name}`
    : "Message Opus";

  return (
    <div className="opus-pane">
      <OpusStrip opus={opus} />

      <div className="opus-toolbar">
        <div className="opus-toolbar-left">
          <SessionsMenu sessions={sessionList} error={sessionsError} />
          <Button
            size="sm"
            className="opus-toggle"
            aria-pressed={includeLog}
            title={
              includeLog
                ? "Hide tool calls that came from Opus sessions outside this dashboard"
                : "Show tool calls that came from Opus sessions outside this dashboard"
            }
            onClick={() => setIncludeLog((value) => !value)}
          >
            Include foreman log
          </Button>
          <SettingsPickers
            project={key}
            model={opus?.model ?? null}
            effort={opus?.effort ?? "high"}
            permissionMode={opus?.permissionMode ?? "auto"}
          />
        </div>
        <div className="opus-toolbar-actions">
          <Button
            size="sm"
            className="opus-toggle"
            aria-pressed={showContext}
            onClick={() => setShowContext((value) => !value)}
          >
            Context
          </Button>
          <Button size="sm" onClick={() => setConfirmNew(true)} disabled={busy !== null}>
            New session
          </Button>
          {running && (
            <Button
              variant="danger"
              size="sm"
              onClick={() => void interrupt()}
              disabled={busy !== null}
            >
              Interrupt
            </Button>
          )}
        </div>
      </div>

      {confirmNew && (
        <div className="opus-confirm">
          <span className="opus-confirm-text">
            Start a new session? This one stays in the list.
          </span>
          <div className="opus-confirm-actions">
            <Button
              variant="primary"
              size="sm"
              onClick={() => void startNew()}
              disabled={busy !== null}
            >
              Start session
            </Button>
            <Button size="sm" onClick={() => setConfirmNew(false)} disabled={busy !== null}>
              Cancel
            </Button>
          </div>
        </div>
      )}

      {opError !== null && (
        <p className="opus-error" role="alert">
          {opError}
        </p>
      )}

      {showContext && <ContextPanel opus={opus} />}

      <section
        className={dropActive ? "panel opus-chat is-drop-target" : "panel opus-chat"}
        onDragEnter={onDragEnter}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
      >
        <div className="opus-thread" ref={threadRef} onScroll={onScroll}>
          {blocks.length === 0 && streaming.length === 0 && permissions.length === 0 && (
            <EmptyState
              title="No conversation yet"
              body={
                offline
                  ? `Sending a message starts a session in ${project.name}.`
                  : "Opus's messages and tool calls will appear here."
              }
            />
          )}

          {blocks.map((block, index) => {
            if (block.kind === "you") {
              return (
                <div key={`you-${block.action.id}`} className="msg msg-you">
                  <span className="msg-label">you</span>
                  <div className="msg-body">
                    <RichText text={block.action.title} />
                    <MessageAttachments names={attachmentNames(block.action)} />
                  </div>
                </div>
              );
            }
            if (block.kind === "opus") {
              return <OpusMessage key={`opus-${block.action.id}`} action={block.action} />;
            }
            if (block.kind === "thought") {
              return (
                <div key={`thought-${block.action.id}`} className="opus-thought">
                  <ActionRow action={block.action} />
                </div>
              );
            }
            if (block.kind === "thoughts") {
              return (
                <ThoughtGroup
                  key={`thoughts-${block.actions[0]?.id ?? index}`}
                  actions={block.actions}
                />
              );
            }
            return (
              <ToolGroup
                key={`tools-${block.actions[0]?.id ?? index}`}
                actions={block.actions}
                autoOpen={running && index > lastYou}
              />
            );
          })}

          {streaming.length > 0 && (
            <div className="msg msg-opus is-streaming">
              <div className="msg-body">
                <RichText text={streaming} caret />
              </div>
            </div>
          )}

          {live !== null && (
            <div className="opus-live">
              <LiveStatusLine live={live} now={liveNow} />
            </div>
          )}

          {permissions.map((request) => (
            <PermissionCard
              key={request.id}
              request={request}
              onResolve={async (allow) => {
                await resolvePermission(request.id, allow);
              }}
            />
          ))}
        </div>

        {!pinned && (
          <div className="opus-jump">
            <Button size="sm" onClick={jumpToLatest}>
              <IconChevron size={12} className="opus-jump-icon" />
              Jump to latest
            </Button>
          </div>
        )}

        <div className="opus-compose">
          <Composer
            key={key}
            ref={composerRef}
            placeholder={placeholder}
            onUpload={(file) => uploadFile(key, file)}
            onSend={send}
          />
        </div>
      </section>
    </div>
  );
}

export function OpusPane() {
  const snapshot = useStore((state) => state.snapshot);
  const actionsByProject = useStore((state) => state.actions);
  const opusTextByProject = useStore((state) => state.opusText);
  const route = useRoute();

  const projects = snapshot?.projects ?? [];
  const routedKey = route.kind === "pane" || route.kind === "builder" ? route.project : null;
  const project =
    (routedKey === null ? undefined : projects.find((item) => item.key === routedKey)) ??
    newestProject(projects);

  if (snapshot === null) {
    return (
      <Panel title="Opus">
        <EmptyState
          title="Connecting"
          body="Waiting for the first snapshot from the foreman server."
        />
      </Panel>
    );
  }

  if (project === undefined) {
    return (
      <Panel title="Opus">
        <EmptyState
          title="No projects yet"
          body="Start the foreman server and open a project to talk to Opus here."
        />
      </Panel>
    );
  }

  return (
    <OpusView
      project={project}
      opus={snapshot.opus.find((item) => item.project === project.key)}
      permissions={snapshot.permissions.filter((request) => request.project === project.key)}
      actions={actionsByProject[project.key] ?? []}
      streamText={opusTextByProject[project.key] ?? ""}
      snapshotAt={snapshot.at}
    />
  );
}

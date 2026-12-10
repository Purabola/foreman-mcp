// The one client store. No state library: a tiny external store fed by the
// SSE stream, read through useSyncExternalStore.
import { useSyncExternalStore } from "react";
import type {
  Action,
  Builder,
  OpusPhase,
  OpusState,
  PermissionRequest,
  Plan,
  Project,
  ProjectKey,
  Question,
  ServerEvent,
  Snapshot,
  Usage,
} from "../shared/types.ts";
import { sampleActions, sampleOpusText, sampleSnapshot } from "./dev/sample.ts";

export type Connection = "connecting" | "live" | "down";

export interface State {
  snapshot: Snapshot | null;
  /** Last 500 actions per project, deduped by id, oldest first. */
  actions: Record<ProjectKey, Action[]>;
  /** Streaming Opus reply text per project. */
  opusText: Record<ProjectKey, string>;
  connection: Connection;
  /**
   * How many times the stream has reopened after a drop. Panes that fetch
   * history use it as a reload key, so events missed while down show up.
   */
  reconnects: number;
}

export const ACTION_CAP = 500;

export function createInitialState(): State {
  return {
    snapshot: null,
    actions: {},
    opusText: {},
    connection: "connecting",
    reconnects: 0,
  };
}

function upsertBy<T>(list: T[], item: T, key: (value: T) => string): T[] {
  const wanted = key(item);
  const index = list.findIndex((value) => key(value) === wanted);
  if (index === -1) return [...list, item];
  const next = list.slice();
  next[index] = item;
  return next;
}

function addAction(actions: Record<ProjectKey, Action[]>, action: Action): Record<ProjectKey, Action[]> {
  const previous = actions[action.project] ?? [];
  const list = previous.filter((existing) => existing.id !== action.id);
  list.push(action);
  list.sort((a, b) => a.at - b.at);
  const capped = list.length > ACTION_CAP ? list.slice(list.length - ACTION_CAP) : list;
  return { ...actions, [action.project]: capped };
}

/** Ids of rows from this server's own Opus sessions (see parse/claude.ts). */
const OPUS_SESSION_PREFIX = "opus:";

/**
 * True for the row that carries a whole finished block of Opus's text. The
 * server streams the same block as `opus_text` deltas first and then sends the
 * block's Action with the full text, so the streamed copy is stale from then
 * on: the timeline renders the block from the action, never twice. Only rows
 * from this server's own Opus sessions count, the same `opus:` ids the pane
 * keeps; a row parsed from the foreman log must not touch the stream.
 */
function rendersOpusText(action: Action): boolean {
  return (
    action.actor === "opus" &&
    (action.kind === "message" || action.kind === "text") &&
    action.id.startsWith(OPUS_SESSION_PREFIX)
  );
}

/** A turn that has ended leaves no streaming text behind. */
const TURN_OVER: ReadonlySet<OpusPhase> = new Set<OpusPhase>([
  "offline",
  "idle",
  "asking_you",
  "error",
]);

function cleared(text: Record<ProjectKey, string>, project: ProjectKey): Record<ProjectKey, string> {
  if ((text[project] ?? "").length === 0) return text;
  return { ...text, [project]: "" };
}

function withoutBuilderQuestion(
  builders: Builder[],
  questionId: string,
  question: Question | undefined,
): Builder[] {
  let changed = false;
  const next = builders.map((builder) => {
    if (question !== undefined && builder.id === question.task) {
      changed = true;
      return { ...builder, openQuestion: question };
    }
    if (builder.openQuestion?.id === questionId) {
      changed = true;
      const copy: Builder = { ...builder };
      delete copy.openQuestion;
      return copy;
    }
    return builder;
  });
  return changed ? next : builders;
}

/**
 * Pure reducer: every ServerEvent variant in shared/types.ts, no mutation of
 * the previous state. Events that patch the snapshot before one has arrived
 * are ignored, except action and opus_text, which live on their own.
 */
export function applyEvent(state: State, event: ServerEvent): State {
  switch (event.type) {
    case "snapshot":
      return { ...state, snapshot: event.data };

    case "project": {
      if (state.snapshot === null) return state;
      const projects: Project[] = upsertBy(state.snapshot.projects, event.data, (p) => p.key);
      return { ...state, snapshot: { ...state.snapshot, projects } };
    }

    case "plan": {
      if (state.snapshot === null) return state;
      const plans: Plan[] = upsertBy(state.snapshot.plans, event.data, (p) => p.project);
      return { ...state, snapshot: { ...state.snapshot, plans } };
    }

    case "builder": {
      if (state.snapshot === null) return state;
      const builders: Builder[] = upsertBy(state.snapshot.builders, event.data, (b) => b.id);
      return { ...state, snapshot: { ...state.snapshot, builders } };
    }

    case "action": {
      // The block whose text just arrived is rendered from this action now:
      // drop its streamed copy so the text never shows twice, and never glued
      // to the next block's first delta.
      const actions = addAction(state.actions, event.data);
      const opusText = rendersOpusText(event.data)
        ? cleared(state.opusText, event.data.project)
        : state.opusText;
      return { ...state, actions, opusText };
    }

    case "question": {
      if (state.snapshot === null) return state;
      const question = event.data;
      const questions: Question[] = upsertBy(state.snapshot.questions, question, (q) => q.id);
      const builders = withoutBuilderQuestion(state.snapshot.builders, question.id, question);
      return { ...state, snapshot: { ...state.snapshot, questions, builders } };
    }

    case "question_resolved": {
      if (state.snapshot === null) return state;
      const questions = state.snapshot.questions.filter((q) => q.id !== event.id);
      const builders = withoutBuilderQuestion(state.snapshot.builders, event.id, undefined);
      return { ...state, snapshot: { ...state.snapshot, questions, builders } };
    }

    case "permission": {
      if (state.snapshot === null) return state;
      const permissions: PermissionRequest[] = upsertBy(
        state.snapshot.permissions,
        event.data,
        (p) => p.id,
      );
      return { ...state, snapshot: { ...state.snapshot, permissions } };
    }

    case "permission_resolved": {
      if (state.snapshot === null) return state;
      const permissions = state.snapshot.permissions.filter((p) => p.id !== event.id);
      return { ...state, snapshot: { ...state.snapshot, permissions } };
    }

    case "opus": {
      if (state.snapshot === null) return state;
      const opus: OpusState[] = upsertBy(state.snapshot.opus, event.data, (o) => o.project);
      const opusText = TURN_OVER.has(event.data.phase)
        ? cleared(state.opusText, event.data.project)
        : state.opusText;
      return { ...state, snapshot: { ...state.snapshot, opus }, opusText };
    }

    case "opus_text": {
      const current = state.opusText[event.project] ?? "";
      return {
        ...state,
        opusText: { ...state.opusText, [event.project]: current + event.text },
      };
    }

    case "usage": {
      if (state.snapshot === null) return state;
      const usage: Usage = event.data;
      return { ...state, snapshot: { ...state.snapshot, usage } };
    }

    case "services": {
      if (state.snapshot === null) return state;
      return { ...state, snapshot: { ...state.snapshot, services: event.data } };
    }

    default: {
      const never: never = event;
      return never;
    }
  }
}

// ── singleton, subscriptions, connection ──

let state: State = createInitialState();
const listeners = new Set<() => void>();

export function getState(): State {
  return state;
}

function emit(): void {
  for (const listener of [...listeners]) listener();
}

export function dispatch(event: ServerEvent): void {
  state = applyEvent(state, event);
  emit();
}

export function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Read a slice of the store. Select primitives or stable references. */
export function useStore<T>(selector: (state: State) => T): T {
  return useSyncExternalStore(
    subscribe,
    () => selector(state),
    () => selector(state),
  );
}

const RECONNECT_DELAYS_MS = [1000, 2000, 5000, 10000];

let source: EventSource | null = null;
let retryCount = 0;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
// True after the stream drops, until it opens again.
let dropped = false;

function setConnection(connection: Connection): void {
  if (state.connection === connection) return;
  state = { ...state, connection };
  emit();
}

function scheduleReconnect(): void {
  if (retryTimer !== null) return;
  const delay = RECONNECT_DELAYS_MS[Math.min(retryCount, RECONNECT_DELAYS_MS.length - 1)];
  retryCount += 1;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    connect();
  }, delay);
}

/** Open the SSE stream and keep it open, with backoff up to 10 s. */
export function connect(): void {
  if (typeof window === "undefined" || typeof EventSource === "undefined") return;
  source?.close();
  source = null;
  setConnection("connecting");

  const events = new EventSource("/api/events");
  source = events;

  events.onopen = () => {
    retryCount = 0;
    if (dropped) {
      // A reopen after a drop: bump the counter so panes refetch history.
      dropped = false;
      state = { ...state, connection: "live", reconnects: state.reconnects + 1 };
      emit();
      return;
    }
    setConnection("live");
  };

  events.onmessage = (message: MessageEvent<string>) => {
    let event: ServerEvent;
    try {
      event = JSON.parse(message.data) as ServerEvent;
    } catch {
      return; // a malformed frame must not kill the stream
    }
    dispatch(event);
  };

  events.onerror = () => {
    dropped = true;
    events.close();
    if (source === events) source = null;
    setConnection("down");
    scheduleReconnect();
  };
}

function groupActions(actions: Action[]): Record<ProjectKey, Action[]> {
  let grouped: Record<ProjectKey, Action[]> = {};
  for (const action of actions) grouped = addAction(grouped, action);
  return grouped;
}

function loadSample(): void {
  state = {
    snapshot: sampleSnapshot,
    actions: groupActions(sampleActions),
    opusText: { ...sampleOpusText },
    connection: "live",
    reconnects: 0,
  };
  emit();
}

/**
 * Called once from main.tsx. `?sample` loads web/app/dev/sample.ts instead of
 * touching the network, so the shell can be shown without the server.
 */
export function initStore(): void {
  if (typeof window === "undefined") return;
  if (new URLSearchParams(window.location.search).has("sample")) {
    loadSample();
    return;
  }
  connect();
}

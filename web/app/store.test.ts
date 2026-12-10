import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  Action,
  Builder,
  OpusState,
  PermissionRequest,
  Plan,
  Project,
  Question,
  Snapshot,
  Usage,
} from "../shared/types.ts";
import { ACTION_CAP, applyEvent, connect, createInitialState, getState } from "./store.ts";
import type { State } from "./store.ts";

const project: Project = {
  key: "a1b2c3d4e5f6",
  root: "/tmp/foreman-mcp",
  name: "foreman-mcp",
  branch: "main",
  lastActivityAt: 1000,
  registered: false,
  active: false,
};

const zeroTokens = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };

const usage: Usage = {
  opencodeGo: null,
  builders: {
    today: { tokens: zeroTokens, costUsd: 0 },
    month: { tokens: zeroTokens, costUsd: 0 },
    byProject: {},
    aggregateTokPerSec: 0,
    avgTokPerSec: null,
  },
  opus: {
    today: { tokens: zeroTokens, costUsd: 0 },
    month: { tokens: zeroTokens, costUsd: 0 },
    byProject: {},
    avgTokPerSec: null,
  },
};

function makeSnapshot(overrides: Partial<Snapshot> = {}): Snapshot {
  return {
    at: 1000,
    services: { opencode: { state: "unknown", startedByForeman: false, idleSince: null, stopsAt: null }, idleMinutes: 60 },
    projects: [project],
    plans: [],
    builders: [],
    questions: [],
    permissions: [],
    opus: [],
    usage,
    ...overrides,
  };
}

function makeBuilder(overrides: Partial<Builder> = {}): Builder {
  return {
    id: "tm1",
    project: project.key,
    title: "App foundation",
    mode: "build",
    state: "running",
    stalled: false,
    dependsOn: [],
    files: [],
    createdAt: 900,
    tokens: zeroTokens,
    costUsd: 0,
    speed: { avgTokPerSec: null, recentTokPerSec: null },
    recent: [],
    live: null,
    artifacts: [],
    ...overrides,
  };
}

function makeAction(overrides: Partial<Action> = {}): Action {
  return {
    id: "a-1",
    at: 1000,
    project: project.key,
    actor: "builder:tm1",
    kind: "command",
    title: "npm test",
    status: "ok",
    ...overrides,
  };
}

function makeQuestion(overrides: Partial<Question> = {}): Question {
  return {
    id: "q-1",
    task: "tm1",
    project: project.key,
    text: "Keep non-ASCII characters?",
    options: ["Keep", "Strip"],
    askedAt: 1000,
    ...overrides,
  };
}

function makePermission(overrides: Partial<PermissionRequest> = {}): PermissionRequest {
  return {
    id: "perm-1",
    project: project.key,
    tool: "Bash",
    input: { command: "npm run build" },
    askedAt: 1000,
    ...overrides,
  };
}

function makeOpus(overrides: Partial<OpusState> = {}): OpusState {
  return {
    project: project.key,
    sessionId: "session-1",
    processAlive: false,
    effort: "high",
    permissionMode: "auto",
    live: null,
    context: null,
    phase: "idle",
    since: 1000,
    model: "claude-opus-4-1",
    tokens: zeroTokens,
    apiEquivCostUsd: 0,
    speed: { avgTokPerSec: null, recentTokPerSec: null },
    contextTokens: null,
    ...overrides,
  };
}

describe("applyEvent", () => {
  it("stores the snapshot", () => {
    const snapshot = makeSnapshot();
    const next = applyEvent(createInitialState(), { type: "snapshot", data: snapshot });
    expect(next.snapshot).toBe(snapshot);
    expect(next.connection).toBe("connecting");
  });

  it("replaces a builder by id instead of appending", () => {
    const state: State = {
      ...createInitialState(),
      snapshot: makeSnapshot({ builders: [makeBuilder({ id: "tm1", title: "old" })] }),
    };
    const next = applyEvent(state, {
      type: "builder",
      data: makeBuilder({ id: "tm1", title: "new" }),
    });
    expect(next.snapshot?.builders).toHaveLength(1);
    expect(next.snapshot?.builders[0].title).toBe("new");
  });

  it("adds builders that are not in the snapshot yet", () => {
    const state: State = { ...createInitialState(), snapshot: makeSnapshot() };
    const next = applyEvent(state, { type: "builder", data: makeBuilder({ id: "tm9" }) });
    expect(next.snapshot?.builders.map((builder) => builder.id)).toEqual(["tm9"]);
  });

  it("upserts projects and plans by key", () => {
    const state: State = { ...createInitialState(), snapshot: makeSnapshot() };
    const moved = applyEvent(
      applyEvent(state, {
        type: "project",
        data: { ...project, branch: "feature/x" },
      }),
      {
        type: "plan",
        data: {
          project: project.key,
          goal: "Ship it",
          steps: [{ id: "s1", title: "Step", status: "todo" }],
          updatedAt: 1200,
        },
      },
    );
    expect(moved.snapshot?.projects).toHaveLength(1);
    expect(moved.snapshot?.projects[0].branch).toBe("feature/x");
    expect(moved.snapshot?.plans[0].goal).toBe("Ship it");

    const renamed = applyEvent(moved, {
      type: "plan",
      data: {
        project: project.key,
        goal: "Ship it twice",
        steps: [],
        updatedAt: 1300,
      },
    });
    expect(renamed.snapshot?.plans).toHaveLength(1);
    expect(renamed.snapshot?.plans[0].goal).toBe("Ship it twice");

    const plan: Plan = {
      project: "0f9e8d7c6b5a",
      goal: "Second",
      steps: [],
      updatedAt: 1400,
    };
    const twoPlans = applyEvent(renamed, { type: "plan", data: plan });
    expect(twoPlans.snapshot?.plans).toHaveLength(2);
  });

  it("dedupes actions by id, keeps them sorted by at and caps at 500", () => {
    let state = createInitialState();

    state = applyEvent(state, {
      type: "action",
      data: makeAction({ id: "a-2", at: 2000 }),
    });
    state = applyEvent(state, {
      type: "action",
      data: makeAction({ id: "a-1", at: 1000 }),
    });
    expect(state.actions[project.key].map((action) => action.id)).toEqual(["a-1", "a-2"]);

    state = applyEvent(state, {
      type: "action",
      data: makeAction({ id: "a-1", at: 1000, title: "npm test (retry)" }),
    });
    expect(state.actions[project.key]).toHaveLength(2);
    expect(state.actions[project.key][0].title).toBe("npm test (retry)");

    let full = createInitialState();
    for (let i = 0; i < ACTION_CAP + 1; i += 1) {
      full = applyEvent(full, {
        type: "action",
        data: makeAction({ id: `bulk-${i}`, at: i }),
      });
    }
    const stored = full.actions[project.key];
    expect(stored).toHaveLength(ACTION_CAP);
    expect(stored[0].id).toBe("bulk-1");
    expect(stored[stored.length - 1].id).toBe(`bulk-${ACTION_CAP}`);
  });

  it("adds an open question, syncs the builder, and removes it on resolve", () => {
    const state: State = {
      ...createInitialState(),
      snapshot: makeSnapshot({ builders: [makeBuilder({ id: "tm1" })] }),
    };
    const question = makeQuestion();
    const asked = applyEvent(state, { type: "question", data: question });
    expect(asked.snapshot?.questions).toHaveLength(1);
    expect(asked.snapshot?.builders[0].openQuestion?.id).toBe(question.id);

    const resolved = applyEvent(asked, {
      type: "question_resolved",
      id: question.id,
      task: question.task,
    });
    expect(resolved.snapshot?.questions).toHaveLength(0);
    expect(resolved.snapshot?.builders[0].openQuestion).toBeUndefined();
  });

  it("adds and removes permission requests", () => {
    const state: State = { ...createInitialState(), snapshot: makeSnapshot() };
    const permission = makePermission();
    const asked = applyEvent(state, { type: "permission", data: permission });
    expect(asked.snapshot?.permissions).toHaveLength(1);

    const denied = applyEvent(asked, {
      type: "permission_resolved",
      id: permission.id,
    });
    expect(denied.snapshot?.permissions).toHaveLength(0);
  });

  it("replaces the Opus state per project", () => {
    const state: State = {
      ...createInitialState(),
      snapshot: makeSnapshot({ opus: [makeOpus({ phase: "idle" })] }),
    };
    const reviewing = applyEvent(state, {
      type: "opus",
      data: makeOpus({ phase: "reviewing", activity: "foreman.diff tm1" }),
    });
    expect(reviewing.snapshot?.opus).toHaveLength(1);
    expect(reviewing.snapshot?.opus[0].phase).toBe("reviewing");
    expect(reviewing.snapshot?.opus[0].activity).toBe("foreman.diff tm1");

    const second = applyEvent(reviewing, {
      type: "opus",
      data: makeOpus({ project: "0f9e8d7c6b5a", phase: "offline" }),
    });
    expect(second.snapshot?.opus).toHaveLength(2);
  });

  it("appends streaming Opus text per project", () => {
    let state = createInitialState();
    state = applyEvent(state, {
      type: "opus_text",
      project: project.key,
      text: "tm2 is close",
    });
    state = applyEvent(state, { type: "opus_text", project: project.key, text: " to done." });
    state = applyEvent(state, { type: "opus_text", project: "0f9e8d7c6b5a", text: "Other" });
    expect(state.opusText[project.key]).toBe("tm2 is close to done.");
    expect(state.opusText["0f9e8d7c6b5a"]).toBe("Other");
  });

  it("drops a block's streamed text once its action arrives, so it never shows twice", () => {
    // claude 2.1.330 writes one API message as several assistant lines with the
    // same message id, one content block per line and stop_reason null: the
    // text of the first message lands, then the next message streams.
    let state = createInitialState();
    state = applyEvent(state, {
      type: "opus_text",
      project: project.key,
      text: "Branch feat/benchmark is created.",
    });
    state = applyEvent(state, {
      type: "opus_text",
      project: project.key,
      text: " I fixed the shot numbers, now handing the work to builders.",
    });
    expect(state.opusText[project.key]).toBe(
      "Branch feat/benchmark is created. I fixed the shot numbers, now handing the work to builders.",
    );

    // The finished block arrives as an action with its whole text.
    state = applyEvent(state, {
      type: "action",
      data: makeAction({
        id: "opus:s1:msg_a:1",
        actor: "opus",
        kind: "message",
        title: "Branch feat/benchmark is created.",
        output: "Branch feat/benchmark is created. I fixed the shot numbers, now handing the work to builders.",
      }),
    });
    expect(state.opusText[project.key]).toBe("");

    // The next message streams from an empty buffer, so no glued text.
    state = applyEvent(state, {
      type: "opus_text",
      project: project.key,
      text: "Now writing the builder specs.",
    });
    expect(state.opusText[project.key]).toBe("Now writing the builder specs.");
  });

  it("keeps the streamed text of a tool or a thought", () => {
    let state = createInitialState();
    state = applyEvent(state, { type: "opus_text", project: project.key, text: "Plan forming." });
    state = applyEvent(state, {
      type: "action",
      data: makeAction({ id: "opus:s1:tool", actor: "opus", kind: "command", title: "git status" }),
    });
    state = applyEvent(state, {
      type: "action",
      data: makeAction({ id: "opus:s1:th", actor: "opus", kind: "thinking", title: "thinking" }),
    });
    expect(state.opusText[project.key]).toBe("Plan forming.");
  });

  it("clears the streamed text when the turn ends", () => {
    let state: State = { ...createInitialState(), snapshot: makeSnapshot() };
    state = applyEvent(state, { type: "opus_text", project: project.key, text: "All parts merged." });
    for (const phase of ["idle", "asking_you", "offline", "error"] as const) {
      const next = applyEvent(state, { type: "opus", data: makeOpus({ phase }) });
      expect(next.opusText[project.key]).toBe("");
    }

    // A running turn keeps it: only the end of the turn clears.
    const running = applyEvent(state, { type: "opus", data: makeOpus({ phase: "thinking" }) });
    expect(running.opusText[project.key]).toBe("All parts merged.");
  });

  it("replaces usage", () => {
    const state: State = { ...createInitialState(), snapshot: makeSnapshot() };
    const next = applyEvent(state, {
      type: "usage",
      data: {
        ...usage,
        builders: { ...usage.builders, today: { tokens: zeroTokens, costUsd: 12.84 } },
      },
    });
    expect(next.snapshot?.usage.builders.today.costUsd).toBe(12.84);
  });

  it("keeps action and opus_text events before a snapshot, ignores snapshot patches", () => {
    let state = createInitialState();
    state = applyEvent(state, {
      type: "builder",
      data: makeBuilder({ id: "tm1" }),
    });
    expect(state.snapshot).toBeNull();

    state = applyEvent(state, {
      type: "action",
      data: makeAction({ id: "a-early" }),
    });
    state = applyEvent(state, {
      type: "opus_text",
      project: project.key,
      text: "hello",
    });
    expect(state.actions[project.key]).toHaveLength(1);
    expect(state.opusText[project.key]).toBe("hello");
  });

  it("never mutates the previous state", () => {
    const state: State = {
      ...createInitialState(),
      snapshot: makeSnapshot({ builders: [makeBuilder()] }),
    };
    const before = structuredClone(state);
    const next = applyEvent(state, {
      type: "builder",
      data: makeBuilder({ title: "changed" }),
    });
    expect(state).toEqual(before);
    expect(next).not.toBe(state);
  });
});

describe("reconnects", () => {
  class FakeSource {
    static all: FakeSource[] = [];
    onopen: (() => void) | null = null;
    onmessage: ((message: MessageEvent<string>) => void) | null = null;
    onerror: (() => void) | null = null;
    closed = false;
    readonly url: string;
    constructor(url: string) {
      this.url = url;
      FakeSource.all.push(this);
    }
    close(): void {
      this.closed = true;
    }
  }

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("counts each reopen after a drop, not the first open", () => {
    vi.useFakeTimers();
    vi.stubGlobal("EventSource", FakeSource);
    const before = getState().reconnects;

    connect();
    FakeSource.all.at(-1)?.onopen?.();
    expect(getState().connection).toBe("live");
    expect(getState().reconnects).toBe(before);

    FakeSource.all.at(-1)?.onerror?.();
    expect(getState().connection).toBe("down");
    vi.advanceTimersByTime(1000);
    FakeSource.all.at(-1)?.onopen?.();
    expect(getState().connection).toBe("live");
    expect(getState().reconnects).toBe(before + 1);

    // A snapshot after the reopen keeps the count.
    FakeSource.all.at(-1)?.onmessage?.(
      new MessageEvent("message", { data: JSON.stringify({ type: "snapshot", data: makeSnapshot() }) }),
    );
    expect(getState().reconnects).toBe(before + 1);
  });
});

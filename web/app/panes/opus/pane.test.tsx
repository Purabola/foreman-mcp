// The Opus pane with a fixed store: a finished thought must show its collapsed
// row and the live line must name what the running process is doing.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { Action, OpusState, Project, Snapshot } from "../../../shared/types.ts";

const KEY = "a1b2c3d4e5f6";

const state = {
  snapshot: null as Snapshot | null,
  actions: {} as Record<string, Action[]>,
  opusText: {} as Record<string, string>,
  connection: "live" as const,
};

vi.mock("../../store.ts", () => ({
  useStore: <T,>(selector: (value: typeof state) => T): T => selector(state),
}));

vi.mock("../../router.ts", () => ({
  useRoute: () => ({ kind: "pane", project: "a1b2c3d4e5f6", pane: "opus" }),
}));

vi.mock("../../api.ts", () => ({
  getActions: vi.fn().mockResolvedValue([]),
  getOpusSessions: vi.fn().mockResolvedValue([]),
  interruptOpus: vi.fn().mockResolvedValue({ ok: true, message: "Interrupted." }),
  messageOpus: vi.fn().mockResolvedValue({ ok: true, message: "Sent." }),
  newOpusSession: vi.fn().mockResolvedValue({ ok: true, message: "New session." }),
  resolvePermission: vi.fn().mockResolvedValue({ ok: true, message: "Allowed." }),
  uploadFile: vi.fn(),
  setOpusSettings: vi.fn().mockResolvedValue({ ok: true, message: "Saved." }),
}));

import { OpusPane } from "./index.tsx";

const project: Project = {
  key: KEY,
  root: "/tmp/foreman-mcp",
  name: "foreman-mcp",
  branch: "main",
  lastActivityAt: Date.now(),
  registered: false,
  active: true,
};

const zeroTokens = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };

function opusState(overrides: Partial<OpusState> = {}): OpusState {
  return {
    project: KEY,
    sessionId: "opus-session-1",
    phase: "thinking",
    since: Date.now() - 5000,
    model: "claude-opus-5-5",
    tokens: zeroTokens,
    apiEquivCostUsd: 0,
    speed: { avgTokPerSec: null, recentTokPerSec: null },
    contextTokens: null,
    processAlive: true,
    effort: "high",
    permissionMode: "auto",
    live: { phase: "thinking", since: Date.now() - 4200 },
    context: null,
    ...overrides,
  };
}

function snapshot(opus: OpusState): Snapshot {
  return {
    at: Date.now(),
    services: {
      opencode: { state: "unknown", startedByForeman: false, idleSince: null, stopsAt: null },
      idleMinutes: 60,
    },
    projects: [project],
    plans: [],
    builders: [],
    questions: [],
    permissions: [],
    opus: [opus],
    usage: {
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
    },
  };
}

function thoughtAction(): Action {
  return {
    id: "opus:opus-session-1:msg_1:0",
    at: Date.now() - 3000,
    project: KEY,
    actor: "opus",
    kind: "thinking",
    title: "The diff is small.",
    output: "The diff is small: two files, both expected.",
    status: "ok",
    durationMs: 4000,
  };
}

beforeEach(() => {
  state.snapshot = snapshot(opusState());
  state.actions = { [KEY]: [thoughtAction()] };
  state.opusText = { [KEY]: "" };
});

afterEach(() => {
  cleanup();
});

describe("OpusPane thinking", () => {
  it("shows a finished thought as the collapsed Thought row and expands it", () => {
    render(<OpusPane />);

    expect(screen.getByText("Thought for 4s")).toBeTruthy();
    const row = screen.getByRole("button", { name: /Thought for 4s/ });
    expect(row.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(row);

    expect(row.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText(/The diff is small: two files/)).toBeTruthy();
  });

  it("shows the live thinking line while a thinking block streams", () => {
    render(<OpusPane />);
    expect(screen.getByText(/^Thinking · \d+s$/)).toBeTruthy();
  });

  it("shows the live wait line for a tool with no result yet", () => {
    state.snapshot = snapshot(
      opusState({
        phase: "tool",
        live: { phase: "tool", tool: "Bash", title: "git status --short", since: Date.now() - 12_000 },
      }),
    );
    render(<OpusPane />);
    expect(screen.getByText(/^Waiting for output · Bash git status --short · \d+s$/)).toBeTruthy();
  });

  it("puts the permission mode in the toolbar", () => {
    render(<OpusPane />);
    const select = screen.getByLabelText("Permissions") as HTMLSelectElement;
    expect(select.value).toBe("auto");
    expect(select.title).toMatch(/^Auto: Claude Code's auto mode/);
  });
});

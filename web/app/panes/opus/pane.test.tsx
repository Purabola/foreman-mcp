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

function thinking(id: string, durationMs: number): Action {
  return {
    id: `opus:opus-session-1:${id}:0`,
    at: Date.now() - 5000,
    project: KEY,
    actor: "opus",
    kind: "thinking",
    title: "thinking",
    status: "ok",
    durationMs,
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

describe("OpusPane thoughts", () => {
  it("folds a run of thoughts into one row that expands to the single rows", () => {
    state.actions = { [KEY]: [thinking("m1", 1000), thinking("m2", 7000), thinking("m3", 1000)] };
    render(<OpusPane />);

    const head = screen.getByRole("button", { name: /3 thoughts · 9s/ });
    expect(head.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByText("3 thoughts · 9s")).toBeTruthy();

    fireEvent.click(head);
    expect(head.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("Thought for 7s")).toBeTruthy();
    expect(screen.getAllByText(/^Thought for \d+s$/)).toHaveLength(3);
  });

  it("keeps a single thought as its own row", () => {
    state.actions = { [KEY]: [thinking("m1", 7000)] };
    render(<OpusPane />);

    expect(screen.queryByText(/thoughts ·/)).toBeNull();
    expect(screen.getByText("Thought for 7s")).toBeTruthy();
  });
});

describe("OpusPane messages", () => {
  it("renders the whole message text from the action, as markdown", () => {
    state.actions = {
      [KEY]: [
        {
          id: "opus:opus-session-1:msg_x:1",
          at: Date.now() - 1000,
          project: KEY,
          actor: "opus",
          kind: "message",
          // The server keeps a short label in `title` and the whole block in `output`.
          title: "Branch feat/benchmark is created. I fixed the shot numbers",
          output: [
            "## What is on the branch",
            "",
            "- **task/**: the specs",
            "- the code",
            "",
            "| file | lines |",
            "| --- | --- |",
            "| markdown.tsx | 340 |",
            "",
            "```sh",
            "npm test",
            "```",
          ].join("\n"),
          status: "ok",
        },
      ],
    };
    const { container } = render(<OpusPane />);

    expect(container.querySelector(".msg-heading")?.textContent).toBe("What is on the branch");
    expect(container.querySelectorAll("li")).toHaveLength(2);
    expect(container.querySelector("table.msg-table")).toBeTruthy();
    expect(container.querySelector(".msg-code")?.textContent).toBe("npm test");
    expect(container.textContent).not.toContain("##");
    expect(container.textContent).not.toContain("| ---");
  });

  it("still shows the first line of a message from an older session file", () => {
    // Before the server sent the whole block in `output`, a message row carried
    // only the text after its first line there.
    state.actions = {
      [KEY]: [
        {
          id: "opus:opus-session-1:msg_old:1",
          at: Date.now() - 1000,
          project: KEY,
          actor: "opus",
          kind: "message",
          title: "Branch feat/benchmark is created.",
          output: "I fixed the shot numbers and handed the work to builders.",
          status: "ok",
        },
      ],
    };
    render(<OpusPane />);

    expect(
      screen.getByText(/Branch feat\/benchmark is created\./),
    ).toBeTruthy();
    expect(
      screen.getByText(/I fixed the shot numbers and handed the work to builders\./),
    ).toBeTruthy();
  });

  it("shows the writing live line while the tool call's input streams", () => {
    state.snapshot = snapshot(
      opusState({
        phase: "thinking",
        live: {
          phase: "writing",
          tool: "foreman.delegate_batch",
          bytes: 41 * 1024,
          since: Date.now() - 130_000,
        },
      }),
    );
    render(<OpusPane />);

    expect(
      screen.getByText(/^Writing foreman\.delegate_batch · 41 KB · \d+m \d+s$/),
    ).toBeTruthy();
  });
});

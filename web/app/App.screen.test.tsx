// The whole shell with several projects on screen: the grid class per count,
// a click on a cell moving the focus (and the sidebar with it), ticking to add
// up to four, and the choice surviving a reload.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { Builder, Plan, Project, Snapshot } from "../shared/types.ts";
import { App } from "./App.tsx";
import { sampleBuilders, sampleSnapshot } from "./dev/sample.ts";
import { PICKED_STORAGE_KEY, SCREEN_STORAGE_KEY } from "./screen.ts";
import { connect, dispatch } from "./store.ts";

function memoryStorage(): Storage {
  const items = new Map<string, string>();
  return {
    get length() {
      return items.size;
    },
    clear: () => items.clear(),
    getItem: (key) => items.get(key) ?? null,
    key: (index) => [...items.keys()][index] ?? null,
    removeItem: (key) => void items.delete(key),
    setItem: (key, value) => void items.set(key, String(value)),
  };
}

const AT = Date.UTC(2026, 11, 8, 17, 20, 0);

function project(key: string, name: string, lastActivityAt: number): Project {
  return { key, root: `/Users/purabola/code/${name}`, name, branch: "main", lastActivityAt, registered: true, active: false };
}

const A = project("aaaaaaaaaaaa", "Battery Monitor", AT + 4);
const B = project("bbbbbbbbbbbb", "Sail", AT + 3);
const C = project("cccccccccccc", "foreman-mcp", AT + 2);
const D = project("dddddddddddd", "foreman-sample", AT + 1);
const E = project("eeeeeeeeeeee", "blog-engine", AT);

function builder(id: string, projectKey: string, overrides: Partial<Builder> = {}): Builder {
  return {
    ...sampleBuilders[0],
    id,
    project: projectKey,
    title: `Task ${id}`,
    state: "running",
    stalled: false,
    costUsd: 0.1,
    openQuestion: undefined,
    startedAt: AT,
    ...overrides,
  };
}

const PLAN: Plan = {
  project: A.key,
  goal: "game auto-off",
  steps: [
    { id: "s1", title: "one", status: "done" },
    { id: "s2", title: "two", status: "done" },
    { id: "s3", title: "three", status: "doing" },
    { id: "s4", title: "four", status: "todo" },
    { id: "s5", title: "five", status: "todo" },
  ],
  updatedAt: AT,
};

const SNAPSHOT: Snapshot = {
  ...sampleSnapshot,
  projects: [A, B, C, D, E],
  plans: [PLAN],
  builders: [
    builder("t1", A.key),
    builder("t2", A.key, { state: "done", endedAt: AT + 186_000 }),
    builder("t3", C.key, {
      openQuestion: { id: "q1", task: "t3", project: C.key, text: "fold bench runs by default?", options: [], askedAt: AT },
    }),
  ],
  questions: [],
  permissions: [],
  opus: [],
};

beforeEach(() => {
  vi.stubGlobal("localStorage", memoryStorage());
  // The single dashboard's Rules panel asks the server; leave it pending.
  vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
  window.location.hash = `#/p/${A.key}/dashboard`;
  dispatch({ type: "snapshot", data: SNAPSHOT });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.location.hash = "";
});

function grid(): HTMLElement | null {
  return document.querySelector(".screen-grid");
}

function tick(name: string): void {
  fireEvent.click(screen.getByRole("button", { name: /^Project:/ }));
  const listbox = screen.getByRole("listbox", { name: "Projects" });
  const option = within(listbox)
    .getAllByRole("option")
    .find((item) => item.querySelector(".picker-item-name")?.textContent === name);
  if (option === undefined) throw new Error(`no option ${name}`);
  fireEvent.click(option.querySelector("[data-box]") as HTMLElement);
  fireEvent.keyDown(screen.getByRole("combobox"), { key: "Escape" });
}

function cellTitles(): string[] {
  return Array.from(document.querySelectorAll(".screen-cell .cell-focus")).map((node) => node.textContent ?? "");
}

describe("projects on screen", () => {
  it("shows today's single dashboard for one project, then a grid class per count", () => {
    render(<App />);
    expect(grid()).toBeNull();
    expect(document.querySelector(".dash")).not.toBeNull();

    tick("Sail");
    expect(grid()?.className).toBe("screen-grid screen-grid-2");
    expect(cellTitles()).toEqual(["Battery Monitor", "Sail"]);

    tick("foreman-mcp");
    expect(grid()?.className).toBe("screen-grid screen-grid-4");
    expect(grid()?.dataset.count).toBe("3");
    expect(document.querySelectorAll(".screen-cell")).toHaveLength(3);

    tick("foreman-sample");
    expect(grid()?.className).toBe("screen-grid screen-grid-4");
    expect(document.querySelectorAll(".screen-cell")).toHaveLength(4);

    // A fifth tick is refused.
    tick("blog-engine");
    expect(document.querySelectorAll(".screen-cell")).toHaveLength(4);
    expect(JSON.parse(localStorage.getItem(SCREEN_STORAGE_KEY) ?? "[]")).toEqual([A.key, B.key, C.key, D.key]);
  });

  it("renders compact cells: status, plan progress, state marks with words, the asking line, idle", () => {
    localStorage.setItem(SCREEN_STORAGE_KEY, JSON.stringify([A.key, C.key, B.key]));
    render(<App />);

    const cells = Array.from(document.querySelectorAll<HTMLElement>(".screen-cell"));
    expect(cells).toHaveLength(3);
    const [battery, foreman, sail] = cells;

    expect(battery.classList.contains("is-focus")).toBe(true);
    expect(battery.querySelector(".cell-status")?.textContent).toBe("2 tasks · $0.20");
    expect(within(battery).getByRole("img", { name: "Plan: 2 of 5 steps done" })).toBeTruthy();
    const rows = Array.from(battery.querySelectorAll(".cell-row"));
    expect(rows.map((row) => row.className)).toEqual(["cell-row is-building", "cell-row is-review"]);
    expect(rows[0].querySelector(".cell-mark")?.textContent).toBe("●");
    expect(rows[0].querySelector(".cell-word")?.textContent).toBe("building");
    expect(rows[1].querySelector(".cell-mark")?.textContent).toBe("◆");
    expect(rows[1].querySelector(".cell-row-state")?.textContent).toBe("to review · 3.1 min");

    const asking = foreman.querySelector(".cell-row.is-asking");
    expect(asking?.querySelector(".cell-mark")?.textContent).toBe("?");
    expect(asking?.querySelector(".cell-ask")?.textContent).toBe("asks: fold bench runs by default?");

    expect(sail.querySelector(".cell-status")?.textContent).toBe("idle");
    expect(sail.querySelector(".cell-idle")?.textContent).toBe("No plan yet.");
  });

  it("moves the focus, the URL and the sidebar to a clicked cell", async () => {
    localStorage.setItem(SCREEN_STORAGE_KEY, JSON.stringify([A.key, B.key]));
    render(<App />);

    const sail = document.querySelectorAll<HTMLElement>(".screen-cell")[1];
    await act(async () => {
      fireEvent.click(sail);
    });
    await waitFor(() => expect(window.location.hash).toBe(`#/p/${B.key}/dashboard`));
    await waitFor(() => expect(sail.classList.contains("is-focus")).toBe(true));

    const nav = screen.getByRole("navigation", { name: "Panes" });
    expect(within(nav).getByRole("link", { name: "Builders" }).getAttribute("href")).toBe(`#/p/${B.key}/builders`);
    expect(screen.getByRole("button", { name: /^Project:/ }).querySelector(".picker-name")?.textContent).toBe("Sail");
    expect(localStorage.getItem(PICKED_STORAGE_KEY)).toBe(JSON.stringify(B.key));
    const onScreen = screen.getByRole("heading", { name: "On screen" }).closest("section") as HTMLElement;
    expect(within(onScreen).getByRole("button", { name: "Sail" }).getAttribute("aria-current")).toBe("true");
    expect(within(sail).getByRole("button", { name: "Sail" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("removing the focused project from the screen focuses the first one left", async () => {
    localStorage.setItem(SCREEN_STORAGE_KEY, JSON.stringify([A.key, B.key]));
    render(<App />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Remove Battery Monitor from the screen" }));
    });
    await waitFor(() => expect(window.location.hash).toBe(`#/p/${B.key}/dashboard`));
    await waitFor(() => expect(grid()).toBeNull());
  });

  it("switching in the picker replaces the focused cell, keeping the grid's shape", async () => {
    localStorage.setItem(SCREEN_STORAGE_KEY, JSON.stringify([A.key, B.key]));
    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: /^Project:/ }));
    const search = screen.getByRole("combobox");
    fireEvent.change(search, { target: { value: "blog" } });
    await act(async () => {
      fireEvent.keyDown(search, { key: "Enter" });
    });
    await waitFor(() => expect(window.location.hash).toBe(`#/p/${E.key}/dashboard`));
    await waitFor(() => expect(cellTitles()).toEqual(["blog-engine", "Sail"]));
  });

  it("a link to another project replaces the picked one instead of adding a cell", async () => {
    localStorage.setItem(SCREEN_STORAGE_KEY, JSON.stringify([A.key]));
    localStorage.setItem(PICKED_STORAGE_KEY, JSON.stringify(A.key));
    window.location.hash = `#/p/${B.key}/dashboard`;
    render(<App />);
    expect(grid()).toBeNull();
    await waitFor(() => expect(JSON.parse(localStorage.getItem(SCREEN_STORAGE_KEY) ?? "[]")).toEqual([B.key]));
  });

  it("lands on the last picked project when the URL names none", async () => {
    localStorage.setItem(PICKED_STORAGE_KEY, JSON.stringify(C.key));
    window.location.hash = "";
    render(<App />);
    await waitFor(() => expect(window.location.hash).toBe(`#/p/${C.key}/dashboard`));
  });

  it("shows the focused project's full pane, not the grid, on other panes", async () => {
    localStorage.setItem(SCREEN_STORAGE_KEY, JSON.stringify([A.key, B.key]));
    window.location.hash = `#/p/${A.key}/usage`;
    render(<App />);
    expect(grid()).toBeNull();
    // The sidebar still lists both projects on screen.
    expect(screen.getByRole("heading", { name: "On screen" })).toBeTruthy();
  });

  it("opens a #/task/<id> link as that builder's detail in its project", async () => {
    window.location.hash = "#/task/t3";
    render(<App />);
    await waitFor(() => expect(window.location.hash).toBe(`#/p/${C.key}/builders/t3`));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /^Project:/ }).querySelector(".picker-name")?.textContent).toBe(
        "foreman-mcp",
      ),
    );
    const nav = screen.getByRole("navigation", { name: "Panes" });
    expect(within(nav).getByRole("link", { name: /Builders/ }).getAttribute("aria-current")).toBe("page");
  });

  it("lands on the dashboard with a note for an unknown task id", async () => {
    localStorage.setItem(PICKED_STORAGE_KEY, JSON.stringify(B.key));
    window.location.hash = "#/task/nope";
    render(<App />);
    await waitFor(() => expect(window.location.hash).toBe(`#/p/${B.key}/dashboard`));
    const note = await screen.findByRole("status");
    expect(note.textContent).toContain("Task nope not found");
    fireEvent.click(within(note).getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByText(/not found/)).toBeNull();
  });

  it("shows the dashboard, not an empty grid, with no projects and stale stored keys", () => {
    localStorage.setItem(SCREEN_STORAGE_KEY, JSON.stringify([A.key, B.key]));
    dispatch({ type: "snapshot", data: { ...SNAPSHOT, projects: [], builders: [], plans: [] } });
    window.location.hash = "";
    render(<App />);
    expect(grid()).toBeNull();
    expect(document.querySelector(".main .pane")).not.toBeNull();
  });

  it("fetches Talk history again when the event stream reopens after a drop", async () => {
    class FakeSource {
      static all: FakeSource[] = [];
      onopen: (() => void) | null = null;
      onmessage: ((message: MessageEvent<string>) => void) | null = null;
      onerror: (() => void) | null = null;
      constructor() {
        FakeSource.all.push(this);
      }
      close(): void {}
    }
    vi.stubGlobal("EventSource", FakeSource);
    const actionCalls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.startsWith("/api/actions")) {
          actionCalls.push(url);
          return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
        }
        return new Promise<Response>(() => {});
      }),
    );
    window.location.hash = `#/p/${A.key}/talk`;
    render(<App />);
    await waitFor(() => expect(actionCalls).toHaveLength(1));

    connect();
    act(() => FakeSource.all.at(-1)?.onopen?.());
    vi.useFakeTimers();
    act(() => FakeSource.all.at(-1)?.onerror?.());
    act(() => vi.advanceTimersByTime(1000));
    vi.useRealTimers();
    act(() => FakeSource.all.at(-1)?.onopen?.());

    await waitFor(() => expect(actionCalls).toHaveLength(2));
  });

  it("shows the unknown-task note above the grid too", async () => {
    localStorage.setItem(SCREEN_STORAGE_KEY, JSON.stringify([A.key, B.key]));
    localStorage.setItem(PICKED_STORAGE_KEY, JSON.stringify(A.key));
    window.location.hash = "#/task/nope";
    render(<App />);
    await waitFor(() => expect(window.location.hash).toBe(`#/p/${A.key}/dashboard`));
    expect((await screen.findByRole("status")).textContent).toContain("Task nope not found");
    expect(grid()).not.toBeNull();
  });
});

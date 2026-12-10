// The Diffs pane: the selection lives in the hash query only, a task from
// another project is never selected, and only the selected task's full diff
// is fetched up front; list totals follow, two at a time.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { Builder, Project, Snapshot, TaskDiff } from "../../../shared/types.ts";
import { sampleBuilders, sampleSnapshot } from "../../dev/sample.ts";
import { dispatch } from "../../store.ts";
import { DiffsPane } from "./index.tsx";

const AT = Date.UTC(2026, 11, 8, 17, 20, 0);

function project(key: string, name: string): Project {
  return { key, root: `/tmp/${name}`, name, branch: "main", lastActivityAt: AT, registered: true, active: false };
}

const A = project("aaaaaaaaaaaa", "alpha");
const B = project("bbbbbbbbbbbb", "beta");

function builder(id: string, projectKey: string, createdAt: number, state: Builder["state"] = "done"): Builder {
  return {
    ...sampleBuilders[0],
    id,
    project: projectKey,
    title: `Title ${id}`,
    state,
    createdAt,
    openQuestion: undefined,
  };
}

function diffFor(id: string, added: number): TaskDiff {
  return {
    task: id,
    truncated: false,
    files: [
      {
        path: `${id}.txt`,
        status: "modified",
        additions: added,
        deletions: 1,
        binary: false,
        hunks: [],
      },
    ],
  };
}

function snapshotWith(builders: Builder[]): Snapshot {
  return { ...sampleSnapshot, projects: [A, B], builders, questions: [], permissions: [], plans: [], opus: [] };
}

interface Pending {
  id: string;
  resolve: () => void;
}

/** A fetch stub that answers /api/tasks/<id>/diff only when told to. */
function deferredFetch() {
  const pending: Pending[] = [];
  const calls: string[] = [];
  const fetchMock = vi.fn((input: RequestInfo | URL) => {
    const url = String(input);
    const match = /\/api\/tasks\/([^/]+)\/diff$/.exec(url);
    if (match === null) return new Promise<Response>(() => {});
    const id = decodeURIComponent(match[1]);
    calls.push(id);
    return new Promise<Response>((resolve) => {
      pending.push({
        id,
        resolve: () =>
          resolve(
            new Response(JSON.stringify(diffFor(id, id.length + 10)), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            }),
          ),
      });
    });
  });
  async function answer(id: string): Promise<void> {
    const index = pending.findIndex((item) => item.id === id);
    if (index === -1) throw new Error(`no pending request for ${id}`);
    const [item] = pending.splice(index, 1);
    await act(async () => {
      item.resolve();
    });
  }
  return { fetchMock, calls, pending, answer };
}

function setUrl(url: string): void {
  window.history.replaceState(null, "", url);
}

beforeEach(() => {
  setUrl("/");
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  setUrl("/");
});

describe("DiffsPane selection", () => {
  it("takes the task from the hash, ignores and removes a stale ?task in the search", async () => {
    const stub = deferredFetch();
    vi.stubGlobal("fetch", stub.fetchMock);
    dispatch({
      type: "snapshot",
      data: snapshotWith([builder("t1", A.key, AT + 2), builder("t2", A.key, AT + 1)]),
    });
    setUrl(`/?task=t1#/p/${A.key}/diffs?task=t2`);

    render(<DiffsPane />);

    expect(screen.getByRole("heading", { name: "Title t2" })).toBeTruthy();
    await waitFor(() => expect(window.location.search).toBe(""));
    expect(stub.calls[0]).toBe("t2");
    expect(window.location.hash).toBe(`#/p/${A.key}/diffs?task=t2`);
  });

  it("writes a click to the hash query, never to the search", async () => {
    const stub = deferredFetch();
    vi.stubGlobal("fetch", stub.fetchMock);
    dispatch({
      type: "snapshot",
      data: snapshotWith([builder("t1", A.key, AT + 2), builder("t2", A.key, AT + 1)]),
    });
    setUrl(`/#/p/${A.key}/diffs`);

    render(<DiffsPane />);
    fireEvent.click(screen.getByRole("button", { name: /t2/ }));

    expect(window.location.search).toBe("");
    expect(window.location.hash).toBe(`#/p/${A.key}/diffs?task=t2`);
    expect(screen.getByRole("heading", { name: "Title t2" })).toBeTruthy();
  });

  it("never selects or fetches a task of another project", async () => {
    const stub = deferredFetch();
    vi.stubGlobal("fetch", stub.fetchMock);
    dispatch({
      type: "snapshot",
      data: snapshotWith([builder("t1", A.key, AT + 2), builder("other", B.key, AT + 5)]),
    });
    setUrl(`/#/p/${A.key}/diffs?task=other`);

    render(<DiffsPane />);

    expect(screen.getByRole("heading", { name: "Title t1" })).toBeTruthy();
    await stub.answer("t1");
    expect(stub.calls).not.toContain("other");
  });

  it("drops the pick when the hash moves to another project", async () => {
    const stub = deferredFetch();
    vi.stubGlobal("fetch", stub.fetchMock);
    dispatch({
      type: "snapshot",
      data: snapshotWith([builder("t1", A.key, AT + 2), builder("b1", B.key, AT + 1)]),
    });
    setUrl(`/#/p/${A.key}/diffs?task=t1`);

    render(<DiffsPane />);
    expect(screen.getByRole("heading", { name: "Title t1" })).toBeTruthy();

    await act(async () => {
      window.location.hash = `#/p/${B.key}/diffs`;
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    expect(screen.getByRole("heading", { name: "Title b1" })).toBeTruthy();
  });
});

describe("DiffsPane loading", () => {
  it("fetches the selected diff first, then list totals two at a time", async () => {
    const stub = deferredFetch();
    vi.stubGlobal("fetch", stub.fetchMock);
    dispatch({
      type: "snapshot",
      data: snapshotWith([
        builder("t1", A.key, AT + 5),
        builder("t2", A.key, AT + 4),
        builder("t3", A.key, AT + 3),
        builder("t4", A.key, AT + 2),
        builder("t5", A.key, AT + 1),
      ]),
    });
    setUrl(`/#/p/${A.key}/diffs?task=t3`);

    render(<DiffsPane />);

    // Only the selected task until its diff settles.
    expect(stub.calls).toEqual(["t3"]);
    await stub.answer("t3");
    expect(screen.getByText("t3.txt", { selector: ".diffs-index-path" })).toBeTruthy();

    // Then the others, at most two in flight.
    await waitFor(() => expect(stub.pending).toHaveLength(2));
    expect(stub.calls).toEqual(["t3", "t1", "t2"]);
    await stub.answer("t1");
    await waitFor(() => expect(stub.calls).toEqual(["t3", "t1", "t2", "t4"]));
    expect(stub.pending).toHaveLength(2);
    await stub.answer("t2");
    await stub.answer("t4");
    await waitFor(() => expect(stub.calls).toHaveLength(5));
    await stub.answer("t5");

    // Every row has its totals, and no task was fetched twice.
    const rows = document.querySelectorAll(".diffs-task-counts");
    expect(rows).toHaveLength(5);
    expect(new Set(stub.calls).size).toBe(stub.calls.length);
  });

  it("does not fetch again a task whose request is already in flight", async () => {
    const stub = deferredFetch();
    vi.stubGlobal("fetch", stub.fetchMock);
    dispatch({
      type: "snapshot",
      data: snapshotWith([builder("t1", A.key, AT + 2), builder("t2", A.key, AT + 1)]),
    });
    setUrl(`/#/p/${A.key}/diffs?task=t1`);

    render(<DiffsPane />);
    await stub.answer("t1");
    await waitFor(() => expect(stub.calls).toEqual(["t1", "t2"]));

    // t2's totals request is still out; selecting it reuses that request.
    fireEvent.click(screen.getByRole("button", { name: /t2/ }));
    expect(stub.calls).toEqual(["t1", "t2"]);
    await stub.answer("t2");
    expect(screen.getByText("t2.txt", { selector: ".diffs-index-path" })).toBeTruthy();
  });
});

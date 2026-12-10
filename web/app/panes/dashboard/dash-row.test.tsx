// The Dashboard's bottom row: Project rules, the Talk snapshot and the Diffs
// snapshot. Talk shows only the newest entries, Diffs reads totals from the
// diffstat endpoint (never a full diff), the headers link to the panes of the
// current project, and each body scrolls inside its own panel.
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import type { Action, Builder, Project, Snapshot } from "../../../shared/types.ts";
import { sampleBuilders, sampleSnapshot } from "../../dev/sample.ts";
import { dispatch } from "../../store.ts";
import { DashboardPane } from "./index.tsx";
import { TALK_SNAPSHOT_SIZE, latestTalk } from "./TalkSnapshot.tsx";

const AT = Date.UTC(2026, 11, 8, 17, 20, 0);
let keySeq = 0;

function freshProject(): Project {
  keySeq += 1;
  const key = `d${String(keySeq).padStart(11, "0")}`;
  return { key, root: `/tmp/p${keySeq}`, name: `p${keySeq}`, branch: "main", lastActivityAt: AT, registered: true, active: false };
}

function builder(id: string, project: string, createdAt: number, state: Builder["state"] = "done"): Builder {
  return { ...sampleBuilders[0], id, project, title: `Title ${id}`, state, createdAt, openQuestion: undefined, stalled: false };
}

function action(id: string, project: string, at: number, kind: Action["kind"] = "message"): Action {
  return { id, at, project, actor: "opus", target: "builder:t1", kind, title: `text ${id}`, status: "ok" };
}

function snapshotWith(project: Project, builders: Builder[]): Snapshot {
  return { ...sampleSnapshot, projects: [project], builders, questions: [], permissions: [], plans: [], opus: [] };
}

interface Stub {
  fetchMock: ReturnType<typeof vi.fn>;
  urls: string[];
}

/** Answers rules (empty), actions (the given page) and diffstat (+id length*10 -1). */
function stubFetch(actions: Action[] = []): Stub {
  const urls: string[] = [];
  const json = (body: unknown) =>
    new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    urls.push(url);
    if (url.endsWith("/rules")) return json({ text: "", path: "/tmp/rules.md", updatedAt: null });
    if (url.includes("/api/actions")) return json(actions);
    const stat = /\/api\/tasks\/([^/]+)\/diffstat$/.exec(url);
    if (stat !== null) {
      const id = decodeURIComponent(stat[1]);
      return json({ task: id, added: id.length * 10, deleted: 1, truncated: false });
    }
    return json({ error: "not stubbed" });
  });
  vi.stubGlobal("fetch", fetchMock);
  return { fetchMock, urls };
}

function region(name: string): HTMLElement {
  return screen.getByRole("region", { name });
}

beforeEach(() => {
  window.history.replaceState(null, "", "/");
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

describe("Dashboard bottom row", () => {
  it("renders the three panels with data", async () => {
    const project = freshProject();
    const key = project.key;
    stubFetch([action("a1", key, AT + 1), action("a2", key, AT + 2, "spec")]);
    dispatch({ type: "snapshot", data: snapshotWith(project, [builder("t1", key, AT), builder("t22", key, AT + 5, "running")]) });
    window.location.hash = `#/p/${key}/dashboard`;

    render(<DashboardPane />);

    expect(region("Project rules")).toBeTruthy();
    const talk = region("Talk");
    expect(await within(talk).findByText("text a2")).toBeTruthy();
    expect(within(talk).getByText("text a1")).toBeTruthy();
    expect(within(talk).getByText("MSG")).toBeTruthy();

    const diffs = region("Diffs");
    expect(within(diffs).getByText("Title t1")).toBeTruthy();
    expect(within(diffs).getByText("Title t22")).toBeTruthy();
    expect(await within(diffs).findByText("+20")).toBeTruthy();
    expect(await within(diffs).findByText("+30")).toBeTruthy();
    // The plan and builders above are still there.
    expect(screen.getByRole("heading", { name: "Builders" })).toBeTruthy();
  });

  it("shows short empty states with no data", async () => {
    const project = freshProject();
    stubFetch([]);
    dispatch({ type: "snapshot", data: snapshotWith(project, []) });
    window.location.hash = `#/p/${project.key}/dashboard`;

    render(<DashboardPane />);

    expect(await within(region("Talk")).findByText("No talk yet.")).toBeTruthy();
    expect(within(region("Diffs")).getByText("No diffs yet.")).toBeTruthy();
    expect(await within(region("Project rules")).findByText(/No project rules yet/)).toBeTruthy();
  });

  it("shows only the newest talk entries, newest first", async () => {
    const project = freshProject();
    const key = project.key;
    const many = Array.from({ length: 30 }, (_, index) => action(`m${index}`, key, AT + index));
    // Tool rows are not talk: they never push messages out of the snapshot.
    const tools = Array.from({ length: 5 }, (_, index) => action(`c${index}`, key, AT + 100 + index, "command"));
    stubFetch([...many, ...tools]);
    dispatch({ type: "snapshot", data: snapshotWith(project, []) });
    window.location.hash = `#/p/${key}/dashboard`;

    render(<DashboardPane />);

    const talk = region("Talk");
    expect(await within(talk).findByText("text m29")).toBeTruthy();
    const messages = talk.querySelectorAll(".talk-msg");
    expect(messages.length).toBe(TALK_SNAPSHOT_SIZE);
    expect(messages[0].textContent).toContain("text m29");
    expect(within(talk).queryByText("text m21")).toBeNull();
    expect(within(talk).queryByText("text c4")).toBeNull();
    expect(within(talk).getByText(`latest ${TALK_SNAPSHOT_SIZE}`)).toBeTruthy();
  });

  it("merges live store actions into the talk snapshot", async () => {
    const project = freshProject();
    const key = project.key;
    stubFetch([action("old", key, AT)]);
    dispatch({ type: "snapshot", data: snapshotWith(project, []) });
    dispatch({ type: "action", data: action("live", key, AT + 10) });
    window.location.hash = `#/p/${key}/dashboard`;

    render(<DashboardPane />);

    const talk = region("Talk");
    expect(await within(talk).findByText("text old")).toBeTruthy();
    expect(talk.querySelectorAll(".talk-msg")[0].textContent).toContain("text live");
  });

  it("reads diff totals from the diffstat endpoint, never the full diff", async () => {
    const project = freshProject();
    const key = project.key;
    const stub = stubFetch([]);
    dispatch({
      type: "snapshot",
      data: snapshotWith(project, [builder("t1", key, AT), builder("t2", key, AT + 1, "merged"), builder("q1", key, AT + 2, "queued")]),
    });
    window.location.hash = `#/p/${key}/dashboard`;

    render(<DashboardPane />);

    const diffs = region("Diffs");
    await waitFor(() => expect(within(diffs).getAllByText("+20").length).toBe(2));
    const taskUrls = stub.urls.filter((url) => url.includes("/api/tasks/"));
    expect(taskUrls.sort()).toEqual(["/api/tasks/t1/diffstat", "/api/tasks/t2/diffstat"]);
    expect(stub.urls.some((url) => /\/diff$/.test(url))).toBe(false);
    // A queued task has no diff: it is not listed.
    expect(within(diffs).queryByText("Title q1")).toBeNull();
  });

  it("links the headers and rows to the Talk and Diffs panes of this project", async () => {
    const project = freshProject();
    const key = project.key;
    stubFetch([]);
    dispatch({ type: "snapshot", data: snapshotWith(project, [builder("t1", key, AT)]) });
    window.location.hash = `#/p/${key}/dashboard`;

    render(<DashboardPane />);

    const talkLink = within(region("Talk")).getByRole("link", { name: "Talk" });
    expect(talkLink.getAttribute("href")).toBe(`#/p/${key}/talk`);
    const diffs = region("Diffs");
    expect(within(diffs).getByRole("link", { name: "Diffs" }).getAttribute("href")).toBe(`#/p/${key}/diffs`);
    const row = within(diffs).getByRole("link", { name: /Title t1/ });
    expect(row.getAttribute("href")).toBe(`#/p/${key}/diffs?task=t1`);
    await within(region("Talk")).findByText("No talk yet.");
  });

  it("keeps many entries inside a scroll container of fixed height", async () => {
    const project = freshProject();
    const key = project.key;
    const builders = Array.from({ length: 40 }, (_, index) => builder(`t${index}`, key, AT + index));
    stubFetch(Array.from({ length: 40 }, (_, index) => action(`m${index}`, key, AT + index)));
    dispatch({ type: "snapshot", data: snapshotWith(project, builders) });
    window.location.hash = `#/p/${key}/dashboard`;

    render(<DashboardPane />);

    const talk = region("Talk");
    await within(talk).findByText("text m39");
    const row = document.querySelector(".dash-row");
    expect(row).not.toBeNull();
    for (const name of ["Talk", "Diffs"]) {
      const panel = region(name);
      expect(panel.parentElement).toBe(row);
      const scroll = panel.querySelector(".panel-body > .dash-snap-scroll");
      expect(scroll).not.toBeNull();
    }
    expect(region("Diffs").querySelectorAll(".diffs-task").length).toBe(40);
    expect(region("Project rules").parentElement).toBe(row);

    // The stylesheet gives the row a bounded height and every body its own scroll.
    // (Vitest runs with css: false, so the rules are read from the file.)
    const css = fs.readFileSync(path.join(import.meta.dirname, "dash-row.css"), "utf8");
    const rule = (selector: string) => {
      const start = css.indexOf(`${selector} {`);
      expect(start).toBeGreaterThan(-1);
      return css.slice(start, css.indexOf("}", start));
    };
    expect(rule(".dash-row")).toMatch(/min-height: clamp\(/);
    expect(rule(".dash-row")).toMatch(/flex: 1 1 0/);
    expect(rule(".dash-row > .panel")).toMatch(/overflow: hidden/);
    expect(rule(".dash-row > .panel > .panel-body")).toMatch(/overflow-y: auto/);
    expect(rule(".dash-snap-scroll")).toMatch(/overflow-y: auto/);
    expect(rule(".dash-snap-scroll")).toMatch(/min-height: 0/);
    expect(css).toMatch(/@media \(max-width: 1099px\)/);
  });
});

describe("latestTalk", () => {
  it("keeps conversation kinds, the newest first, at most the size", () => {
    const actions = [
      action("a", "p", 1),
      action("b", "p", 2, "command"),
      action("c", "p", 3, "question"),
      action("d", "p", 4, "read"),
      action("e", "p", 5, "answer"),
    ];
    expect(latestTalk(actions, 2).map((item) => item.id)).toEqual(["e", "c"]);
    expect(latestTalk(actions).map((item) => item.id)).toEqual(["e", "c", "a"]);
  });
});

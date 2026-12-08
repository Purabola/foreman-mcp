import { describe, expect, it } from "vitest";
import type { Action, Builder, Question, TaskState } from "../../../shared/types.ts";
import { parseHash } from "../../router.ts";
import { countFilter, filterBuilders, mergeActions, openQuestionKey } from "./lib.ts";

const PROJECT = "a1b2c3d4e5f6";
const AT = Date.UTC(2026, 11, 8, 17, 20, 0);
const ZERO_TOKENS = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };

function makeBuilder(id: string, state: TaskState, overrides: Partial<Builder> = {}): Builder {
  return {
    id,
    project: PROJECT,
    title: `Builder ${id}`,
    mode: "build",
    state,
    stalled: false,
    dependsOn: [],
    files: [],
    createdAt: AT,
    tokens: ZERO_TOKENS,
    costUsd: 0,
    speed: { avgTokPerSec: null, recentTokPerSec: null },
    recent: [],
    live: null,
    artifacts: [],
    ...overrides,
  };
}

function makeQuestion(id: string, overrides: Partial<Question> = {}): Question {
  return {
    id,
    task: "tm1",
    project: PROJECT,
    text: `Question ${id}`,
    options: [],
    askedAt: AT,
    ...overrides,
  };
}

function makeAction(id: string, at: number, overrides: Partial<Action> = {}): Action {
  return {
    id,
    at,
    project: PROJECT,
    actor: "builder:tm1",
    task: "tm1",
    kind: "command",
    title: `Action ${id}`,
    status: "ok",
    ...overrides,
  };
}

const BUILDERS: Builder[] = [
  makeBuilder("run", "running", { title: "Dashboard pane" }),
  makeBuilder("start", "starting", { title: "Talk pane" }),
  makeBuilder("queue", "queued", { title: "Usage pane" }),
  makeBuilder("done", "done", { title: "Server skeleton" }),
  makeBuilder("stop", "stopped", { title: "Old server" }),
  makeBuilder("fail", "failed", { title: "Broken parser" }),
  makeBuilder("merge", "merged", { title: "App foundation" }),
  makeBuilder("discard", "discarded", { title: "First draft" }),
  makeBuilder("ask", "running", {
    title: "Builders pane",
    openQuestion: makeQuestion("q-1", { task: "ask" }),
  }),
];

function ids(builders: Builder[]): string[] {
  return builders.map((builder) => builder.id);
}

describe("filterBuilders chips", () => {
  it("keeps merged and discarded builders out of All", () => {
    expect(ids(filterBuilders(BUILDERS, "all", ""))).toEqual([
      "run",
      "start",
      "queue",
      "done",
      "stop",
      "fail",
      "ask",
    ]);
  });

  it("Active is only starting and running", () => {
    expect(ids(filterBuilders(BUILDERS, "active", ""))).toEqual(["run", "start", "ask"]);
  });

  it("Asking is builders with an open question", () => {
    expect(ids(filterBuilders(BUILDERS, "asking", ""))).toEqual(["ask"]);
  });

  it("Done, Merged and Discarded are their own buckets", () => {
    expect(ids(filterBuilders(BUILDERS, "done", ""))).toEqual(["done"]);
    expect(ids(filterBuilders(BUILDERS, "merged", ""))).toEqual(["merge"]);
    expect(ids(filterBuilders(BUILDERS, "discarded", ""))).toEqual(["discard"]);
  });

  it("counts every chip from the full project list", () => {
    expect(countFilter(BUILDERS, "all")).toBe(7);
    expect(countFilter(BUILDERS, "active")).toBe(3);
    expect(countFilter(BUILDERS, "asking")).toBe(1);
    expect(countFilter(BUILDERS, "done")).toBe(1);
    expect(countFilter(BUILDERS, "merged")).toBe(1);
    expect(countFilter(BUILDERS, "discarded")).toBe(1);
  });
});

describe("filterBuilders search", () => {
  it("matches the title, case-insensitively, and the id", () => {
    expect(ids(filterBuilders(BUILDERS, "all", "dashboard"))).toEqual(["run"]);
    expect(ids(filterBuilders(BUILDERS, "all", "QUEUE"))).toEqual(["queue"]);
    expect(ids(filterBuilders(BUILDERS, "all", "fail"))).toEqual(["fail"]);
  });

  it("combines the chip and the search box", () => {
    // "App foundation" matches the title but is merged, so All hides it.
    expect(filterBuilders(BUILDERS, "all", "app foundation")).toEqual([]);
    expect(ids(filterBuilders(BUILDERS, "merged", "app foundation"))).toEqual(["merge"]);
    expect(filterBuilders(BUILDERS, "active", "server")).toEqual([]);
  });

  it("ignores surrounding whitespace and shows everything on an empty query", () => {
    expect(ids(filterBuilders(BUILDERS, "done", "   "))).toEqual(["done"]);
  });
});

describe("mergeActions", () => {
  it("appends live actions to the detail history, newest last", () => {
    const base = [makeAction("a-1", 1000), makeAction("a-2", 2000)];
    const live = [makeAction("a-3", 3000)];
    const merged = mergeActions(base, live);

    expect(merged.map((action) => action.id)).toEqual(["a-1", "a-2", "a-3"]);
    expect(merged[merged.length - 1].id).toBe("a-3");
  });

  it("does not duplicate an action the store repeats", () => {
    const base = [makeAction("a-1", 1000), makeAction("a-2", 2000)];
    const live = [makeAction("a-2", 2000), makeAction("a-2", 2000), makeAction("a-3", 3000)];
    const merged = mergeActions(base, live);

    expect(merged).toHaveLength(3);
    expect(merged.map((action) => action.id)).toEqual(["a-1", "a-2", "a-3"]);
  });

  it("takes the newer copy when the same id changes", () => {
    const base = [makeAction("a-1", 1000, { status: "running", title: "npm test" })];
    const live = [makeAction("a-1", 1000, { status: "ok", title: "npm test" })];
    const merged = mergeActions(base, live);

    expect(merged).toHaveLength(1);
    expect(merged[0].status).toBe("ok");
  });

  it("sorts an out-of-order live action into place", () => {
    const base = [makeAction("a-1", 1000), makeAction("a-3", 3000)];
    const live = [makeAction("a-2", 2000)];
    expect(mergeActions(base, live).map((action) => action.id)).toEqual(["a-1", "a-2", "a-3"]);
  });
});

describe("openQuestionKey", () => {
  it("is empty while the builder asks nothing", () => {
    expect(openQuestionKey([])).toBe("");
  });

  it("changes when a question is answered and drops out of the open set", () => {
    const before = openQuestionKey([makeQuestion("q-1")]);
    const after = openQuestionKey([]);
    expect(before).toBe("q-1");
    expect(after).not.toBe(before);
  });

  it("ignores the order the store lists the questions in", () => {
    const one = makeQuestion("q-1");
    const two = makeQuestion("q-2");
    expect(openQuestionKey([one, two])).toBe(openQuestionKey([two, one]));
  });
});

describe("pane links with a hash query", () => {
  it("parses the #/p/<key>/diffs?task=<id> link other panes use", () => {
    expect(parseHash(`#/p/${PROJECT}/diffs?task=tm9`)).toEqual({
      kind: "pane",
      project: PROJECT,
      pane: "diffs",
    });
  });

  it("still parses the plain pane and builder routes", () => {
    expect(parseHash(`#/p/${PROJECT}/builders`)).toEqual({
      kind: "pane",
      project: PROJECT,
      pane: "builders",
    });
    expect(parseHash(`#/p/${PROJECT}/builders/tm1`)).toEqual({
      kind: "builder",
      project: PROJECT,
      taskId: "tm1",
    });
  });
});

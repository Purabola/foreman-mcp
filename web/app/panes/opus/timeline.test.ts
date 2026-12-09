import { describe, expect, it } from "vitest";
import type { Action } from "../../../shared/types.ts";
import { conversationActions, groupTimeline, mergeActions } from "./timeline.ts";

const PROJECT = "a1b2c3d4e5f6";
const AT = Date.UTC(2026, 11, 8, 17, 20, 0);

function action(id: string, overrides: Partial<Action> = {}): Action {
  return {
    id,
    at: AT,
    project: PROJECT,
    actor: "opus",
    kind: "command",
    title: "npm test",
    status: "ok",
    ...overrides,
  };
}

describe("groupTimeline", () => {
  it("groups consecutive tool rows between messages", () => {
    const blocks = groupTimeline([
      action("a1", { kind: "read", title: "web/app/store.ts" }),
      action("a2", { kind: "command", title: "npm test" }),
      action("a3", { actor: "you", kind: "message", title: "Check tm2" }),
      action("a4", { kind: "text", title: "tm2 looks right." }),
      action("a5", { kind: "command", title: "npx tsc" }),
    ]);

    expect(blocks.map((block) => block.kind)).toEqual(["tools", "you", "opus", "tools"]);
    const first = blocks[0];
    expect(first?.kind === "tools" ? first.actions.map((item) => item.id) : []).toEqual([
      "a1",
      "a2",
    ]);
    const last = blocks[3];
    expect(last?.kind === "tools" ? last.actions.map((item) => item.id) : []).toEqual(["a5"]);
  });

  it("keeps two messages apart even when no tool row sits between them", () => {
    const blocks = groupTimeline([
      action("m1", { actor: "you", kind: "message", title: "One" }),
      action("m2", { kind: "message", title: "Two" }),
    ]);
    expect(blocks.map((block) => block.kind)).toEqual(["you", "opus"]);
  });

  it("gives a finished thought its own block instead of hiding it in a tool group", () => {
    const blocks = groupTimeline([
      action("t1", { kind: "command", title: "npm test" }),
      action("th", { kind: "thinking", title: "Tests look green.", durationMs: 7000 }),
      action("t2", { kind: "command", title: "npx tsc" }),
    ]);
    expect(blocks.map((block) => block.kind)).toEqual(["tools", "thought", "tools"]);
    const thought = blocks[1];
    expect(thought?.kind === "thought" ? thought.action.id : "").toBe("th");
  });

  it("folds consecutive thoughts into one run that keeps their order", () => {
    const blocks = groupTimeline([
      action("th1", { kind: "thinking", title: "One", durationMs: 1000 }),
      action("th2", { kind: "thinking", title: "Two", durationMs: 7000 }),
      action("th3", { kind: "thinking", title: "Three", durationMs: 1000 }),
    ]);

    expect(blocks.map((block) => block.kind)).toEqual(["thoughts"]);
    const run = blocks[0];
    expect(run?.kind === "thoughts" ? run.actions.map((item) => item.id) : []).toEqual([
      "th1",
      "th2",
      "th3",
    ]);
  });

  it("keeps thoughts apart while a visible tool row or message sits between them", () => {
    const blocks = groupTimeline([
      action("th1", { kind: "thinking", durationMs: 1000 }),
      action("tool", { kind: "command" }),
      action("th2", { kind: "thinking", durationMs: 1000 }),
      action("msg", { kind: "message", title: "Text" }),
      action("th3", { kind: "thinking", durationMs: 1000 }),
    ]);

    expect(blocks.map((block) => block.kind)).toEqual([
      "thought",
      "tools",
      "thought",
      "opus",
      "thought",
    ]);
  });
});

describe("mergeActions", () => {
  it("dedupes by id, sorts oldest first and lets the later copy win", () => {
    const old = action("same", { at: AT + 2, title: "old" });
    const fresh = action("same", { at: AT + 2, title: "fresh" });
    const earlier = action("earlier", { at: AT + 1 });

    const merged = mergeActions([old], [fresh, earlier]);
    expect(merged.map((item) => item.id)).toEqual(["earlier", "same"]);
    expect(merged[1]?.title).toBe("fresh");
  });
});

describe("conversationActions", () => {
  it("drops builder rows and permission rows", () => {
    const rows = conversationActions([
      action("opus:s1:tool"),
      action("opus:s1:perm", { kind: "permission" }),
      action("builder", { actor: "builder:tm2" }),
      action("you", { actor: "you", kind: "message" }),
    ]);
    expect(rows.map((item) => item.id)).toEqual(["opus:s1:tool", "you"]);
  });

  it("keeps only Opus rows from this dashboard's own sessions", () => {
    const rows = conversationActions([
      action("opus:s1:tool", { kind: "command" }),
      // Actor opus, but parsed from the foreman log of another session.
      action("log-4412", { kind: "command" }),
      action("you", { actor: "you", kind: "message" }),
    ]);
    expect(rows.map((item) => item.id)).toEqual(["opus:s1:tool", "you"]);
  });

  it("brings the foreman log rows back when asked", () => {
    const rows = conversationActions(
      [
        action("opus:s1:tool", { kind: "command" }),
        action("log-4412", { kind: "command" }),
      ],
      true,
    );
    expect(rows.map((item) => item.id)).toEqual(["opus:s1:tool", "log-4412"]);
  });
});

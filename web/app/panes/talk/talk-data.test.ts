import { describe, expect, it } from "vitest";
import type { Action, ActionKind, Actor } from "../../../shared/types.ts";
import {
  DEFAULT_GROUPS,
  GROUP_GAP_MS,
  KIND_GROUP_OF,
  dayKey,
  filterActions,
  groupActions,
  mergeActions,
  parseTalkFilters,
  talkFilterSearch,
} from "./talk-data.ts";
import type { TalkFilters } from "./talk-data.ts";

const PROJECT = "a1b2c3d4e5f6";

function action(id: string, at: number, actor: Actor, kind: ActionKind): Action {
  return { id, at, project: PROJECT, actor, kind, title: id, status: "ok" };
}

function localDay(year: number, month: number, day: number, h: number, m: number, s: number): number {
  return new Date(year, month - 1, day, h, m, s).getTime();
}

describe("kind groups", () => {
  it("puts every kind in one of the four groups", () => {
    expect(KIND_GROUP_OF.spec).toBe("conversation");
    expect(KIND_GROUP_OF.message).toBe("conversation");
    expect(KIND_GROUP_OF.done).toBe("conversation");
    expect(KIND_GROUP_OF.command).toBe("commands");
    expect(KIND_GROUP_OF.read).toBe("files");
    expect(KIND_GROUP_OF.search).toBe("files");
    expect(KIND_GROUP_OF.web).toBe("other");
    expect(KIND_GROUP_OF.thinking).toBe("other");
    expect(KIND_GROUP_OF.error).toBe("other");
  });
});

describe("filterActions", () => {
  const listed: Action[] = [
    action("a", 1, "opus", "spec"),
    action("b", 2, "builder:tm1", "command"),
    action("c", 3, "builder:tm1", "edit"),
    action("d", 4, "you", "message"),
    action("e", 5, "opus", "web"),
  ];

  it("keeps everything when the actor is All and all groups are on", () => {
    const filters: TalkFilters = {
      actor: null,
      groups: ["conversation", "commands", "files", "other"],
    };
    expect(filterActions(listed, filters).map((item) => item.id)).toEqual(["a", "b", "c", "d", "e"]);
  });

  it("filters by actor", () => {
    const filters: TalkFilters = {
      actor: "builder:tm1",
      groups: ["conversation", "commands", "files", "other"],
    };
    expect(filterActions(listed, filters).map((item) => item.id)).toEqual(["b", "c"]);
  });

  it("filters by kind group", () => {
    expect(
      filterActions(listed, { actor: null, groups: ["files"] }).map((item) => item.id),
    ).toEqual(["c"]);
    expect(
      filterActions(listed, { actor: null, groups: ["conversation", "other"] }).map(
        (item) => item.id,
      ),
    ).toEqual(["a", "d", "e"]);
  });

  it("applies actor and kind group together, and returns nothing when both miss", () => {
    expect(
      filterActions(listed, { actor: "opus", groups: ["commands"] }).map((item) => item.id),
    ).toEqual([]);
    expect(
      filterActions(listed, { actor: "opus", groups: ["conversation"] }).map((item) => item.id),
    ).toEqual(["a"]);
  });

  it("returns nothing when no kind group is selected", () => {
    expect(filterActions(listed, { actor: null, groups: [] })).toEqual([]);
  });
});

describe("groupActions", () => {
  const base = localDay(2026, 12, 8, 17, 20, 0);

  it("groups the same actor within 60 s", () => {
    const groups = groupActions([
      action("a", base, "builder:tm1", "read"),
      action("b", base + 30_000, "builder:tm1", "command"),
      action("c", base + GROUP_GAP_MS, "builder:tm1", "write"),
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0].actor).toBe("builder:tm1");
    expect(groups[0].items.map((item) => item.id)).toEqual(["a", "b", "c"]);
  });

  it("starts a new group after a pause longer than 60 s", () => {
    const groups = groupActions([
      action("a", base, "builder:tm1", "read"),
      action("b", base + GROUP_GAP_MS + 1, "builder:tm1", "command"),
    ]);
    expect(groups).toHaveLength(2);
    expect(groups[1].items.map((item) => item.id)).toEqual(["b"]);
  });

  it("starts a new group when the actor changes, then groups the return", () => {
    const groups = groupActions([
      action("a", base, "opus", "spec"),
      action("b", base + 5_000, "builder:tm1", "read"),
      action("c", base + 10_000, "builder:tm1", "edit"),
      action("d", base + 15_000, "opus", "answer"),
    ]);
    expect(groups.map((group) => group.actor)).toEqual(["opus", "builder:tm1", "opus"]);
    expect(groups[1].items.map((item) => item.id)).toEqual(["b", "c"]);
  });

  it("splits at a day boundary even 2 s apart", () => {
    const late = localDay(2026, 12, 8, 23, 59, 59);
    const early = localDay(2026, 12, 9, 0, 0, 1);
    const groups = groupActions([
      action("a", late, "builder:tm1", "command"),
      action("b", early, "builder:tm1", "command"),
    ]);
    expect(groups).toHaveLength(2);
    expect(dayKey(late)).toBe("2026-12-08");
    expect(groups[0].day).toBe("2026-12-08");
    expect(groups[1].day).toBe("2026-12-09");
  });

  it("returns no groups for no actions", () => {
    expect(groupActions([])).toEqual([]);
  });
});

describe("mergeActions", () => {
  it("dedupes by id, keeps the live copy and sorts oldest first", () => {
    const stale = action("b", 20, "opus", "command");
    const fresh: Action = { ...stale, status: "error" };
    const merged = mergeActions(
      [action("b", 20, "opus", "command"), action("c", 30, "opus", "read")],
      [action("a", 10, "opus", "read"), fresh],
    );
    expect(merged.map((item) => item.id)).toEqual(["a", "b", "c"]);
    expect(merged[1].status).toBe("error");
  });
});

describe("URL query round trip", () => {
  it("reads the default view from an empty query", () => {
    const filters = parseTalkFilters("");
    expect(filters.actor).toBeNull();
    expect(filters.groups).toEqual([...DEFAULT_GROUPS]);
    expect(talkFilterSearch(filters)).toBe("");
  });

  it("reads actor and kind groups", () => {
    expect(parseTalkFilters("?actor=builder%3Atm1&kinds=files,other")).toEqual({
      actor: "builder:tm1",
      groups: ["files", "other"],
    });
  });

  it("treats an empty kinds param as no group selected", () => {
    expect(parseTalkFilters("?kinds=").groups).toEqual([]);
    expect(talkFilterSearch({ actor: null, groups: [] })).toBe("kinds=");
  });

  it("ignores unknown kind names", () => {
    expect(parseTalkFilters("?kinds=bogus").groups).toEqual([]);
  });

  it("survives a parse -> search -> parse cycle", () => {
    const views: TalkFilters[] = [
      { actor: null, groups: ["files"] },
      { actor: "you", groups: ["conversation", "other"] },
      { actor: "builder:tm4", groups: ["conversation", "commands", "files", "other"] },
      { actor: "foreman", groups: [] },
    ];
    for (const view of views) {
      const search = talkFilterSearch(view);
      const parsed = parseTalkFilters(`?${search}`);
      expect(parsed.actor).toBe(view.actor);
      expect(parsed.groups).toEqual(view.groups);
      expect(talkFilterSearch(parsed)).toBe(search);
    }
  });
});

import { describe, expect, it } from "vitest";
import type { Project } from "../../shared/types.ts";
import { inOrder, keptOrder, mergeOrder, moveAmongPeers, moveNextTo } from "./sidebarOrder.ts";

function project(key: string, lastActivityAt: number): Project {
  return { key, root: `/tmp/${key}`, name: key, branch: "main", lastActivityAt, registered: false, active: false };
}

describe("sidebar order", () => {
  it("keeps saved keys, drops missing ones and duplicates, appends new ones newest first", () => {
    const projects = [project("a", 1), project("b", 3), project("c", 2), project("d", 9)];
    expect(mergeOrder(["c", "gone", "a", "c"], projects)).toEqual(["c", "a", "d", "b"]);
  });

  it("saves unknown keys in place, drops duplicates, appends new ones newest first", () => {
    const projects = [project("a", 1), project("b", 3), project("c", 2), project("d", 9)];
    expect(keptOrder(["c", "gone", "a", "c"], projects)).toEqual(["c", "gone", "a", "d", "b"]);
    // No projects yet: the saved list stays whole.
    expect(keptOrder(["x", "y"], [])).toEqual(["x", "y"]);
  });

  it("maps an order to projects", () => {
    const projects = [project("a", 1), project("b", 2)];
    expect(inOrder(["b", "x", "a"], projects).map((p) => p.key)).toEqual(["b", "a"]);
  });

  it("moves a key before or after another", () => {
    expect(moveNextTo(["a", "b", "c", "d"], "d", "b", "before")).toEqual(["a", "d", "b", "c"]);
    expect(moveNextTo(["a", "b", "c", "d"], "a", "c", "after")).toEqual(["b", "c", "a", "d"]);
    expect(moveNextTo(["a", "b"], "a", "zz", "after")).toEqual(["a", "b"]);
  });

  it("moves among peers past keys of the other list", () => {
    // b and d are sections; a and c are other projects between them.
    expect(moveAmongPeers(["a", "b", "c", "d"], ["b", "d"], "d", -1)).toEqual(["a", "d", "b", "c"]);
    expect(moveAmongPeers(["a", "b", "c", "d"], ["b", "d"], "b", -1)).toEqual(["a", "b", "c", "d"]);
  });
});

import { describe, expect, it } from "vitest";
import { DEFAULT_ROUTE, PANES, buildHash, parseHash } from "./router.ts";
import type { Route } from "./router.ts";

describe("router", () => {
  it("parses a pane route", () => {
    expect(parseHash("#/p/a1b2c3d4e5f6/dashboard")).toEqual({
      kind: "pane",
      project: "a1b2c3d4e5f6",
      pane: "dashboard",
    });
  });

  it("parses a builder detail route", () => {
    expect(parseHash("#/p/a1b2c3d4e5f6/builders/tm1")).toEqual({
      kind: "builder",
      project: "a1b2c3d4e5f6",
      taskId: "tm1",
    });
  });

  it("parses a task link by id alone", () => {
    expect(parseHash("#/task/tm12")).toEqual({ kind: "task", taskId: "tm12" });
    expect(parseHash("#/task/")).toEqual(DEFAULT_ROUTE);
    expect(buildHash({ kind: "task", taskId: "tm12" })).toBe("#/task/tm12");
  });

  it("parses the gallery route", () => {
    expect(parseHash("#/gallery")).toEqual({ kind: "gallery" });
  });

  it("defaults on empty, unknown pane and malformed hashes", () => {
    expect(parseHash("")).toEqual(DEFAULT_ROUTE);
    expect(parseHash("#/")).toEqual(DEFAULT_ROUTE);
    expect(parseHash("#/p/a1b2c3d4e5f6/nope")).toEqual(DEFAULT_ROUTE);
    expect(parseHash("#/p//dashboard")).toEqual(DEFAULT_ROUTE);
    expect(parseHash("#/p/a1b2c3d4e5f6/builders/")).toEqual({
      kind: "pane",
      project: "a1b2c3d4e5f6",
      pane: "builders",
    });
  });

  it("sends the hidden Opus pane to the same project's dashboard", () => {
    expect(PANES).not.toContain("opus");
    expect(parseHash("#/p/a1b2c3d4e5f6/opus")).toEqual({
      kind: "pane",
      project: "a1b2c3d4e5f6",
      pane: "dashboard",
    });
  });

  it("builds hashes for every route shape", () => {
    expect(buildHash({ kind: "gallery" })).toBe("#/gallery");
    expect(buildHash({ kind: "builder", project: "abc", taskId: "tm1" })).toBe(
      "#/p/abc/builders/tm1",
    );
    expect(buildHash({ kind: "pane", project: "abc", pane: "talk" })).toBe("#/p/abc/talk");
    expect(buildHash(DEFAULT_ROUTE)).toBe("#/");
  });

  it("round-trips every pane", () => {
    for (const pane of PANES) {
      const route: Route = { kind: "pane", project: "a1b2c3d4e5f6", pane };
      expect(parseHash(buildHash(route))).toEqual(route);
    }
  });
});

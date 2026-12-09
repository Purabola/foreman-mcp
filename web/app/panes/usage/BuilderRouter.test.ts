import { describe, expect, it } from "vitest";
import type { RouterState } from "../../../shared/types.ts";
import { statusLine } from "./BuilderRouter.tsx";

const base: RouterState = {
  mode: "auto",
  route: "go",
  model: "opencode-go/deepseek-v4.1-flash",
  pinnedByEnv: false,
  peakNow: true,
  nextSwitchAt: null,
};

describe("builder billing status", () => {
  it("names the route, the reason and the next switch in auto mode", () => {
    const now = Date.UTC(2026, 11, 9, 1, 34);
    const line = statusLine({ ...base, nextSwitchAt: Date.UTC(2026, 11, 9, 4) }, now);
    expect(line).toMatch(/^Now: OpenCode Go \(DeepSeek peak hours\)\. Switches to DeepSeek API at /);
  });

  it("says off-peak when auto bills DeepSeek", () => {
    const line = statusLine({ ...base, route: "deepseek", model: "deepseek/deepseek-flash", peakNow: false }, 0);
    expect(line).toBe("Now: DeepSeek API (DeepSeek off-peak).");
  });

  it("states a pinned mode plainly", () => {
    expect(statusLine({ ...base, mode: "deepseek", route: "deepseek" }, 0)).toBe("New builder runs bill DeepSeek API.");
  });

  it("explains an env override", () => {
    expect(statusLine({ ...base, pinnedByEnv: true }, 0)).toMatch(/FOREMAN_MODEL pins builders/);
  });
});

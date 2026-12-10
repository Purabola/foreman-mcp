// Tests for the builder router in src/core.js: which provider a builder run
// bills, by mode and by DeepSeek's peak hours (01:00-04:00 and 06:00-10:00
// UTC, Monday to Friday).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-router-home-"));
process.env.FOREMAN_HOME = home;
delete process.env.FOREMAN_MODEL;
delete process.env.FOREMAN_BUILDER_VARIANT;
const C = await import("../src/core.js");

// 2026-12-09 is a Wednesday, 2026-12-12 a Saturday.
const wed = (h, m = 0) => Date.UTC(2026, 11, 9, h, m);
const sat = (h) => Date.UTC(2026, 11, 12, h);

test("peak hours are the two weekday UTC windows, ends exclusive", () => {
  assert.equal(C.isDeepseekPeak(wed(0, 59)), false);
  assert.equal(C.isDeepseekPeak(wed(1, 0)), true);
  assert.equal(C.isDeepseekPeak(wed(3, 59)), true);
  assert.equal(C.isDeepseekPeak(wed(4, 0)), false);
  assert.equal(C.isDeepseekPeak(wed(5, 0)), false);
  assert.equal(C.isDeepseekPeak(wed(6, 0)), true);
  assert.equal(C.isDeepseekPeak(wed(9, 59)), true);
  assert.equal(C.isDeepseekPeak(wed(10, 0)), false);
  assert.equal(C.isDeepseekPeak(wed(18, 0)), false);
  assert.equal(C.isDeepseekPeak(sat(2)), false, "weekends are off-peak");
});

test("the next switch is the next window edge, skipping the weekend", () => {
  assert.equal(C.nextPeakChange(wed(1, 34)), wed(4));
  assert.equal(C.nextPeakChange(wed(4, 30)), wed(6));
  assert.equal(C.nextPeakChange(wed(12)), Date.UTC(2026, 11, 10, 1));
  // Friday 12:00 -> Monday 01:00
  assert.equal(C.nextPeakChange(Date.UTC(2026, 11, 11, 12)), Date.UTC(2026, 11, 14, 1));
});

test("Muse Ember is the default route when no router file exists", () => {
  fs.rmSync(path.join(home, "router.json"), { force: true });
  assert.equal(C.routerSettings().mode, "ember", "ember by default since 2026-12-10");
  assert.equal(C.builderModel(wed(2)), `${C.ROUTES.ember}#high`);
  assert.equal(C.routerState(wed(2)).route, "ember");
  assert.equal(C.routerState(wed(2)).nextSwitchAt, null, "no peak switch outside auto");
});

test("auto bills DeepSeek off-peak and Go in peak hours; the other modes pin one", () => {
  C.setRouterMode("auto");
  assert.equal(C.routerSettings().mode, "auto");
  assert.equal(C.builderModel(wed(2)), `${C.ROUTES.go}#high`, "builders are pinned to high effort");
  assert.equal(C.builderModel(wed(12)), `${C.ROUTES.deepseek}#high`);
  assert.equal(C.routeOfModel(`${C.ROUTES.deepseek}#high`), "deepseek");
  assert.equal(C.ROUTES.deepseek, "deepseek/deepseek-flash", "the direct DeepSeek provider, not a router");
  C.setRouterMode("go");
  assert.equal(C.builderModel(wed(12)), `${C.ROUTES.go}#high`);
  assert.equal(C.routerState(wed(12)).nextSwitchAt, null);
  C.setRouterMode("deepseek");
  assert.equal(C.builderModel(wed(2)), `${C.ROUTES.deepseek}#high`);
  assert.throws(() => C.setRouterMode("openrouter"), /router mode must be one of/);
  C.setRouterMode("auto");
  const state = C.routerState(wed(2));
  assert.deepEqual(state, {
    mode: "auto",
    route: "go",
    model: `${C.ROUTES.go}#high`,
    pinnedByEnv: false,
    peakNow: true,
    nextSwitchAt: wed(4),
  });
});

test("a broken router file falls back to the default (ember)", () => {
  fs.writeFileSync(path.join(home, "router.json"), "{not json");
  assert.equal(C.routerSettings().mode, "ember");
});

test("setting the router mode leaves no temp file behind", () => {
  C.setRouterMode("go");
  assert.deepEqual(fs.readdirSync(home).filter((f) => f.startsWith("router.json") && f !== "router.json"), []);
  assert.equal(C.routerSettings().mode, "go");
  C.setRouterMode("auto");
});

test("FOREMAN_MODEL overrides the router", () => {
  process.env.FOREMAN_MODEL = "opencode-go/deepseek-v4.1-flash";
  try {
    C.setRouterMode("deepseek");
    assert.equal(C.builderModel(wed(12)), "opencode-go/deepseek-v4.1-flash#high");
    const state = C.routerState(wed(12));
    assert.equal(state.pinnedByEnv, true);
    assert.equal(state.route, "go");
  } finally {
    delete process.env.FOREMAN_MODEL;
    C.setRouterMode("auto");
  }
});

test("the context cap covers every route, so a route change keeps the file", () => {
  const parsed = JSON.parse(C.builderConfigText(400_000));
  assert.equal(parsed.providers["opencode-go"].models["deepseek-v4.1-flash"].limit.context, 400_000);
  assert.equal(parsed.providers.deepseek.models["deepseek-flash"].limit.context, 400_000);
  assert.equal(parsed.providers.meta.models["muse-ember-1.1"].limit.context, 400_000);
});

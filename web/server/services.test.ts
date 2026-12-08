// The service manager: idle logic on an injected clock and a fake command
// runner, plus the mapping of the two service API answers. No real service is
// ever started or stopped here.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServiceManager, parseContext, parseUsage } from "./services.ts";
import type { CommandResult } from "./services.ts";

const start = 1_700_000_000_000;

const usageRaw = {
  location: { directory: "/Users/me" },
  data: {
    workspace: { id: "org_1", name: "Personal", usageURL: "https://opencode.ai/console/org_1/activity/overview" },
    go: {
      rolling: { percent: 0, limited: false, resetsAt: 1796771223000 },
      weekly: { percent: 12, limited: false, resetsAt: 1797206400000 },
      monthly: { percent: 40, limited: true, resetsAt: 1799429133000 },
    },
    budgets: [],
  },
};

const contextRaw = {
  data: {
    sessionID: "ses_1",
    throughSeq: 228,
    compactionCount: 2,
    window: {
      measured: 94934,
      limit: 1048576,
      compactionTrigger: 891290,
      model: { id: "deepseek/deepseek-v4.1-flash-1017" },
    },
    prompt: {
      system: [
        { label: "Agent prompt: builder", tokens: 910 },
        { label: "date", tokens: 7 },
      ],
      tools: [
        { label: "edit", tokens: 430 },
        { label: "glob", tokens: 177 },
      ],
    },
  },
};

function usageOf(raw: unknown): ReturnType<typeof parseUsage> {
  return parseUsage(raw, start);
}

test("Go usage maps every window, the URL and the fetch time", () => {
  const usage = usageOf(usageRaw);
  assert.ok(usage);
  assert.deepEqual(usage.rolling, { percent: 0, limited: false, resetsAt: 1796771223000 });
  assert.deepEqual(usage.weekly, { percent: 12, limited: false, resetsAt: 1797206400000 });
  assert.deepEqual(usage.monthly, { percent: 40, limited: true, resetsAt: 1799429133000 });
  assert.equal(usage.usageURL, "https://opencode.ai/console/org_1/activity/overview");
  assert.equal(usage.fetchedAt, start);
});

test("Go usage is null without data.go or without a whole window", () => {
  assert.equal(usageOf(null), null);
  assert.equal(usageOf({ data: { workspace: {} } }), null);
  assert.equal(
    usageOf({ data: { go: { rolling: { percent: 0, limited: false, resetsAt: 1 } } } }),
    null,
    "weekly and monthly are required too",
  );
});

test("builder context maps the window, prompt parts and tool tokens", () => {
  const context = parseContext(contextRaw, start);
  assert.ok(context);
  assert.equal(context.used, 94934);
  assert.equal(context.limit, 1048576);
  assert.equal(context.compactAt, 891290);
  assert.equal(context.compactions, 2);
  assert.deepEqual(context.system, [
    { label: "Agent prompt: builder", tokens: 910 },
    { label: "date", tokens: 7 },
  ]);
  assert.equal(context.toolsTokens, 607);
  assert.equal(context.model, "deepseek/deepseek-v4.1-flash-1017");
  assert.equal(context.measuredAt, start);
});

test("builder context is null without a measured window", () => {
  assert.equal(parseContext(null, start), null);
  assert.equal(parseContext({ data: { window: { limit: 10 } } }, start), null);
  assert.equal(parseContext({ data: { window: { measured: 10 } } }, start), null);
});

interface FakeService {
  command: (args: string[]) => CommandResult;
  calls: string[];
  isUp: () => boolean;
}

function fakeService(initial: "running" | "stopped"): FakeService {
  let up = initial === "running";
  const calls: string[] = [];
  const command = (args: string[]): CommandResult => {
    calls.push(args.join(" "));
    if (args[0] === "service") {
      if (args[1] === "status") {
        return { status: 0, stdout: up ? "http://127.0.0.1:1234\n" : "stopped\n", stderr: "" };
      }
      if (args[1] === "start") {
        up = true;
        return { status: 0, stdout: "Starting background server...\n", stderr: "" };
      }
      if (args[1] === "stop") {
        up = false;
        return { status: 0, stdout: "", stderr: "" };
      }
    }
    if (args[0] === "api") return { status: 1, stdout: "", stderr: "not available" };
    return { status: 0, stdout: "", stderr: "" };
  };
  return { command, calls, isUp: () => up };
}

function managerAt(clock: () => number, service: FakeService, appRunning: () => boolean, env: NodeJS.ProcessEnv = {}) {
  return createServiceManager({
    timers: false,
    now: clock,
    command: service.command,
    appRunning,
    env,
    http: async () => {
      throw new Error("no HTTP in this test");
    },
  });
}

test("server start starts a stopped service and remembers it started it", async () => {
  const service = fakeService("stopped");
  const manager = managerAt(() => start, service, () => false);
  await manager.start();

  assert.equal(manager.state().opencode.state, "running");
  assert.equal(manager.state().opencode.startedByForeman, true);
  assert.equal(manager.state().opencode.idleSince, start);
  assert.ok(service.calls.includes("service start"));
  manager.close();
});

test("a service that was already running does not belong to foreman and is never stopped", async () => {
  let now = start;
  const service = fakeService("running");
  const manager = managerAt(() => now, service, () => false);
  await manager.start();
  assert.equal(manager.state().opencode.startedByForeman, false);
  assert.equal(manager.state().opencode.stopsAt, null);

  service.calls.length = 0;
  now += 4 * 60 * 60_000;
  manager.notifyBuilders([]);
  await manager.tick(true);

  assert.equal(manager.state().opencode.state, "running");
  assert.equal(manager.state().opencode.stopsAt, null);
  assert.ok(!service.calls.includes("service stop"), "foreman did not start it, so it leaves it alone");
  manager.close();
});

test("an idle service foreman started is stopped after the timeout, then started again for a builder", async () => {
  let now = start;
  const service = fakeService("stopped");
  const manager = managerAt(() => now, service, () => false);
  await manager.start();
  assert.equal(manager.state().opencode.state, "running");

  manager.notifyBuilders([{ session: "ses_1", state: "running" }]);
  assert.equal(manager.state().opencode.idleSince, null);
  assert.equal(manager.state().opencode.stopsAt, null);

  now += 10 * 60_000;
  manager.notifyBuilders([{ session: "ses_1", state: "done" }]);
  assert.equal(manager.state().opencode.idleSince, now);
  assert.equal(manager.state().opencode.stopsAt, now + 60 * 60_000);

  now += 59 * 60_000;
  await manager.tick(true);
  assert.equal(manager.state().opencode.state, "running", "not yet");

  now += 2 * 60_000;
  await manager.tick(true);
  assert.equal(manager.state().opencode.state, "stopped");
  assert.equal(service.isUp(), false);
  assert.equal(manager.usage(), null);

  manager.notifyBuilders([{ session: "ses_2", state: "queued" }]);
  await manager.tick(true);
  assert.equal(manager.state().opencode.state, "running", "a queued builder brings the service back");
  assert.equal(service.isUp(), true);
  manager.close();
});

test("the idle rule waits while the OpenCode desktop app is running", async () => {
  let now = start;
  let app = true;
  const service = fakeService("stopped");
  const manager = managerAt(() => now, service, () => app);
  await manager.start();
  manager.notifyBuilders([{ session: "ses_1", state: "running" }]);
  manager.notifyBuilders([]);

  now += 2 * 60 * 60_000;
  await manager.tick(true);
  assert.equal(manager.state().opencode.state, "running");
  assert.equal(manager.state().opencode.stopsAt, null, "the app needs the service");

  app = false;
  now += 10_000;
  await manager.tick(true);
  assert.equal(manager.state().opencode.state, "stopped");
  manager.close();
});

test("FOREMAN_IDLE_MIN changes the timeout and a bad value falls back to 60", async () => {
  const service = fakeService("stopped");
  const five = managerAt(() => start, service, () => false, { FOREMAN_IDLE_MIN: "5" });
  await five.start();
  five.notifyBuilders([]);
  assert.equal(five.idleMinutes, 5);
  assert.equal(five.state().opencode.stopsAt, start + 5 * 60_000);
  five.close();

  const fallback = createServiceManager({ timers: false, now: () => start, command: service.command, env: { FOREMAN_IDLE_MIN: "nope" } });
  assert.equal(fallback.idleMinutes, 60);
  fallback.close();
});

test("the usage poll maps the service answer and falls back to the CLI", async () => {
  const service = fakeService("running");
  const manager = createServiceManager({
    timers: false,
    now: () => start,
    command: service.command,
    appRunning: () => false,
    http: async () => usageRaw,
  });
  await manager.start();
  await manager.tick(true);
  const usage = manager.usage();
  assert.ok(usage);
  assert.equal(usage.weekly.percent, 12);
  assert.equal(usage.fetchedAt, start);
  manager.close();

  const cliService = fakeService("running");
  const original = cliService.command;
  const fallback = createServiceManager({
    timers: false,
    now: () => start,
    command: (args) =>
      args[0] === "api" && args[1] === "experimental.usage.limits"
        ? { status: 0, stdout: JSON.stringify(usageRaw), stderr: "" }
        : original(args),
    appRunning: () => false,
    http: async () => {
      throw new Error("HTTP is down");
    },
  });
  await fallback.start();
  await fallback.tick(true);
  assert.equal(fallback.usage()?.monthly.percent, 40, "the CLI filled the gap");
  fallback.close();
});

test("context is polled for running builders and kept after they stop", async () => {
  let now = start;
  const service = fakeService("running");
  const manager = createServiceManager({
    timers: false,
    now: () => now,
    command: service.command,
    appRunning: () => false,
    http: async (apiPath) => {
      if (apiPath.includes("/usage/limits")) return usageRaw;
      if (apiPath.includes("/context/usage")) return contextRaw;
      throw new Error("unexpected path");
    },
  });
  await manager.start();
  manager.notifyBuilders([{ session: "ses_1", state: "running" }]);
  await manager.tick(true);

  const context = manager.context("ses_1");
  assert.ok(context);
  assert.equal(context.used, 94934);
  assert.equal(context.toolsTokens, 607);

  now += 20_000;
  manager.notifyBuilders([{ session: "ses_1", state: "done" }]);
  await manager.tick(true);
  assert.equal(manager.context("ses_1")?.used, 94934, "the last value survives the stop");
  manager.close();
});

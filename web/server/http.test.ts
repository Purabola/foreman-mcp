// End-to-end checks for the dashboard server: a temp FOREMAN_HOME is seeded
// before core.js is imported, then the server listens on an ephemeral port on
// 127.0.0.1. No real builder is ever started.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { Action, Attachment, OpusSessionInfo, Project, Snapshot, TaskDetail } from "../shared/types.ts";
import type { OpusProvider } from "./opus-stub.ts";
import { zeroOpusUsage } from "./opus-stub.ts";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-http-test-"));
process.env.FOREMAN_HOME = home;

const eventsFixture = new URL("./parse/fixtures/events.jsonl", import.meta.url);
const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();

const C = await import("../../src/core.js");
const { createServiceStub } = await import("./services.ts");
const { createServer } = await import("./http.ts");

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

const taskDir = path.join(home, "tasks", "thttp");
fs.mkdirSync(taskDir, { recursive: true });
writeJson(path.join(taskDir, "meta.json"), {
  id: "thttp",
  title: "HTTP task",
  mode: "build",
  files: [],
  project: root,
  depends_on: [],
  plan_step: null,
  session: "ses_http",
  agent: "builder",
  created: new Date(Date.now() - 60_000).toISOString(),
  state: "done",
  cwd: root,
  branch: null,
  base: null,
});
fs.writeFileSync(path.join(taskDir, "spec.md"), "Spec for thttp\n");
fs.copyFileSync(eventsFixture, path.join(taskDir, "events.jsonl"));
writeJson(path.join(taskDir, "questions", "qhttp.json"), {
  question: "Ship it?",
  options: ["yes", "no"],
  my_default: "yes",
  t: new Date(Date.now() - 30_000).toISOString(),
});
fs.writeFileSync(
  path.join(home, "log.jsonl"),
  JSON.stringify({ t: new Date(Date.now() - 50_000).toISOString(), from: "OPUS", to: "thttp", kind: "spec", text: "HTTP task\nDo it" }) + "\n",
);

// Artifacts: only images named in a task's done.json may be read back, so the
// seed lists one image and one text file and leaves another image out.
const artifactDir = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-http-artifacts-"));
const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const shot = path.join(artifactDir, "shot.png");
fs.writeFileSync(shot, pngBytes);
const shotLink = path.join(artifactDir, "shot-link.png");
fs.symlinkSync(shot, shotLink);
const unlisted = path.join(artifactDir, "unlisted.png");
fs.writeFileSync(unlisted, pngBytes);
const notes = path.join(artifactDir, "notes.txt");
fs.writeFileSync(notes, "plain text\n");
writeJson(path.join(taskDir, "done.json"), {
  summary: "Built it",
  artifacts: [shot, notes],
  t: new Date(Date.now() - 5_000).toISOString(),
});

// A quiet provider: this file tests the HTTP surface, and no Claude Code
// process may ever start from a test.
const sent: { project: string; text: string; attachments: Attachment[] }[] = [];
const settingsChanges: {
  project: string;
  settings: { model?: string; effort?: string; permissionMode?: string };
}[] = [];

function fakeOpus(): OpusProvider {
  return {
    states: () => [],
    permissions: () => [],
    usage: zeroOpusUsage,
    sessions: (): OpusSessionInfo[] => [],
    send: async (project, text, attachments) => {
      sent.push({ project, text, attachments: attachments ?? [] });
      return "Sent to Opus.";
    },
    setSettings: async (project, settings) => {
      settingsChanges.push({ project, settings });
      return "Saved. Your next message starts this session with a new model.";
    },
    newSession: async () => "New session.",
    interrupt: async () => "Interrupted.",
    resolvePermission: async () => "Allowed.",
    subscribe: () => () => {},
  };
}

const server = await createServer({ port: 0, home, watch: false, opus: fakeOpus(), services: createServiceStub() });
const key = C.projectKey(root);

after(async () => {
  await server.close();
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(artifactDir, { recursive: true, force: true });
});

// node:http request helper, because fetch manages some headers itself.
function rawRequest(url: string, headers: Record<string, string>, method = "GET"): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        body += chunk;
      });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

test("GET /api/snapshot returns the snapshot as JSON", async () => {
  const res = await fetch(`${server.url}/api/snapshot`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /application\/json/);
  const snapshot = (await res.json()) as Snapshot;
  assert.equal(snapshot.projects.length, 1);
  assert.equal(snapshot.projects[0].key, key);
  assert.equal(snapshot.builders.length, 1);
  assert.equal(snapshot.builders[0].id, "thttp");
  assert.equal(snapshot.builders[0].openQuestion?.id, "qhttp");
});

test("the first SSE event is the full snapshot", async () => {
  const ac = new AbortController();
  const res = await fetch(`${server.url}/api/events`, { signal: ac.signal });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/);
  const reader = res.body?.getReader();
  assert.ok(reader);

  let text = "";
  const decoder = new TextDecoder();
  while (!text.includes("\n\n") && text.length < 100_000) {
    const chunk = await reader.read();
    if (chunk.done) break;
    text += decoder.decode(chunk.value, { stream: true });
  }
  ac.abort();

  assert.ok(text.startsWith("data: "), `first chunk starts with data: (${text.slice(0, 40)})`);
  const payload = JSON.parse(text.slice("data: ".length, text.indexOf("\n\n"))) as { type: string; data: Snapshot };
  assert.equal(payload.type, "snapshot");
  assert.equal(payload.data.builders.length, 1);
});

test("a foreign Host header is rejected with 403", async () => {
  const { status } = await rawRequest(`${server.url}/api/snapshot`, { host: "evil.example:4319" });
  assert.equal(status, 403);
});

test("a POST without a JSON Content-Type is 415", async () => {
  const res = await fetch(`${server.url}/api/tasks/thttp/stop`, { method: "POST" });
  assert.equal(res.status, 415);
  const body = (await res.json()) as { error: string };
  assert.match(body.error, /Content-Type/);
});

test("a request body over 1 MB is refused", async () => {
  const body = JSON.stringify({ text: "x".repeat(1024 * 1024 + 64) });
  const result = await new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = http.request(
      `${server.url}/api/tasks/thttp/message`,
      { method: "POST", headers: { "content-type": "application/json" } },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          text += chunk;
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text }));
      },
    );
    req.on("error", reject);
    req.end(body);
  });
  assert.equal(result.status, 400);
  assert.match(result.body, /too large/);
});

test("a POST from a foreign Origin is rejected with 403", async () => {
  const { status } = await rawRequest(
    `${server.url}/api/tasks/thttp/stop`,
    { "content-type": "application/json", origin: "http://evil.example" },
    "POST",
  );
  assert.equal(status, 403);
});

test("a known task action calls ops and returns ok", async () => {
  const res = await fetch(`${server.url}/api/tasks/thttp/stop`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { ok: boolean; message: string };
  assert.equal(body.ok, true);
  assert.match(body.message, /done/);
});

test("an unknown task is a 400 with a message", async () => {
  const res = await fetch(`${server.url}/api/tasks/tnosuchtask/stop`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(res.status, 400);
  const body = (await res.json()) as { error: string };
  assert.match(body.error, /unknown task/);
});

test("Opus endpoints reach the provider through the real API", async () => {
  const res = await fetch(`${server.url}/api/opus/${key}/message`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "hello" }),
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, message: "Sent to Opus." });
  assert.deepEqual(
    sent.map((item) => `${item.project}:${item.text}`),
    [`${key}:hello`],
  );
  assert.deepEqual(sent[0].attachments, []);

  const sessions = await fetch(`${server.url}/api/opus/${key}/sessions`);
  assert.equal(sessions.status, 200);
  assert.deepEqual(await sessions.json(), []);

  const unknown = await fetch(`${server.url}/api/permissions/nope`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ allow: true }),
  });
  assert.equal(unknown.status, 200);
});

test("POST /api/uploads stores the file and a message id resolves to it", async () => {
  const png = Buffer.from("89504e470d0a1a0a0000000d4948445200000001", "hex");
  const upload = await fetch(`${server.url}/api/uploads`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      project: key,
      name: "../../Screen Shot.png",
      type: "image/png",
      data: png.toString("base64"),
    }),
  });
  assert.equal(upload.status, 200);
  const attachment = (await upload.json()) as Attachment;
  assert.equal(attachment.isImage, true);
  assert.equal(attachment.size, png.length);
  assert.equal(attachment.type, "image/png");
  // Path parts are stripped, the rest is a safe charset.
  assert.equal(attachment.name, "Screen-Shot.png");
  assert.equal(path.dirname(attachment.path), path.join(home, "attachments", key));
  assert.ok(path.basename(attachment.path).startsWith(`${attachment.id}-`));
  assert.deepEqual(fs.readFileSync(attachment.path), png);

  const message = await fetch(`${server.url}/api/opus/${key}/message`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "look", attachments: [attachment.id] }),
  });
  assert.equal(message.status, 200);
  const last = sent[sent.length - 1];
  assert.equal(last.text, "look");
  assert.equal(last.attachments.length, 1);
  assert.equal(last.attachments[0].id, attachment.id);
  assert.equal(last.attachments[0].path, attachment.path);

  // A project the dashboard does not list is a 404 before any lookup. (That
  // an id belongs to one project only is pinned in uploads.test.ts.)
  const elsewhere = await fetch(`${server.url}/api/opus/ffffffffffff/message`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "look", attachments: [attachment.id] }),
  });
  assert.equal(elsewhere.status, 404);
  assert.match(((await elsewhere.json()) as { error: string }).error, /unknown project/);

  const unknown = await fetch(`${server.url}/api/opus/${key}/message`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "look", attachments: ["nosuchid"] }),
  });
  assert.equal(unknown.status, 400);
});

test("the upload route takes more than the 1 MB API limit, and not more than 20 MB", async () => {
  const big = Buffer.alloc(1536 * 1024, 0x41);
  const upload = await fetch(`${server.url}/api/uploads`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ project: key, name: "big.pdf", type: "application/pdf", data: big.toString("base64") }),
  });
  assert.equal(upload.status, 200, "1.5 MB passes the route's own limit");
  const attachment = (await upload.json()) as Attachment;
  assert.equal(attachment.size, big.length);
  assert.equal(attachment.isImage, false, "a pdf is not an image");

  // A decoded payload over 20 MB is a 413 even when it fits the body limit.
  const tooBig = Buffer.alloc(20 * 1024 * 1024 + 1, 0x41);
  const refused = await fetch(`${server.url}/api/uploads`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ project: key, name: "huge.bin", type: "application/octet-stream", data: tooBig.toString("base64") }),
  });
  assert.equal(refused.status, 413);
  assert.match(((await refused.json()) as { error: string }).error, /20 MB/);
});

test("POST /api/opus/:project/settings validates the model and the effort", async () => {
  const ok = await fetch(`${server.url}/api/opus/${key}/settings`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "claude-opus-5-5", effort: "max" }),
  });
  assert.equal(ok.status, 200);
  assert.equal(settingsChanges.at(-1)?.project, key);
  assert.deepEqual(settingsChanges.at(-1)?.settings, { model: "claude-opus-5-5", effort: "max" });

  const badModel = await fetch(`${server.url}/api/opus/${key}/settings`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-9" }),
  });
  assert.equal(badModel.status, 400);
  assert.match(((await badModel.json()) as { error: string }).error, /model must be one of/);

  const badEffort = await fetch(`${server.url}/api/opus/${key}/settings`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ effort: "extreme" }),
  });
  assert.equal(badEffort.status, 400);
  assert.match(((await badEffort.json()) as { error: string }).error, /effort must be one of/);

  const mode = await fetch(`${server.url}/api/opus/${key}/settings`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ permissionMode: "manual" }),
  });
  assert.equal(mode.status, 200);
  assert.deepEqual(settingsChanges.at(-1)?.settings, { permissionMode: "manual" });

  const badMode = await fetch(`${server.url}/api/opus/${key}/settings`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ permissionMode: "yolo" }),
  });
  assert.equal(badMode.status, 400);
  assert.match(((await badMode.json()) as { error: string }).error, /permissionMode must be one of/);

  const empty = await fetch(`${server.url}/api/opus/${key}/settings`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(empty.status, 400);
  assert.equal(settingsChanges.length, 2, "a rejected change never reaches the provider");
});

test("GET /api/tasks/:id returns the detail, unknown ids 404", async () => {
  const res = await fetch(`${server.url}/api/tasks/thttp`);
  assert.equal(res.status, 200);
  const detail = (await res.json()) as TaskDetail;
  assert.equal(detail.builder.id, "thttp");
  assert.match(detail.spec, /Spec for thttp/);
  assert.equal(detail.questions.length, 1);

  const missing = await fetch(`${server.url}/api/tasks/tnosuchtask`);
  assert.equal(missing.status, 404);
});

test("ids from the URL are checked before they reach a file path: 400 for a bad shape, 404 for unknown", async () => {
  const json = { "content-type": "application/json" };
  const changesBefore = settingsChanges.length;
  const sentBefore = sent.length;
  const homeBefore = fs.readdirSync(home).sort();
  const outside = path.join(path.dirname(home), "escape");

  const cases: { url: string; init?: RequestInit; status: number }[] = [
    { url: "/api/opus/..%2F..%2Fescape/settings", init: { method: "POST", headers: json, body: JSON.stringify({ effort: "low" }) }, status: 400 },
    { url: "/api/opus/..%2F/sessions", status: 400 },
    { url: "/api/opus/..%2F..%2Fescape/message", init: { method: "POST", headers: json, body: JSON.stringify({ text: "hi" }) }, status: 400 },
    { url: "/api/opus/ffffffffffff/settings", init: { method: "POST", headers: json, body: JSON.stringify({ effort: "low" }) }, status: 404 },
    { url: "/api/opus/ffffffffffff/new", init: { method: "POST", headers: json, body: "{}" }, status: 404 },
    { url: "/api/projects/..%2F..%2Fescape/rules", status: 400 },
    { url: "/api/projects/..%2F..%2Fescape/rules", init: { method: "POST", headers: json, body: JSON.stringify({ text: "x" }) }, status: 400 },
    { url: "/api/projects/ffffffffffff/rules", init: { method: "POST", headers: json, body: JSON.stringify({ text: "x" }) }, status: 404 },
    { url: "/api/projects/..%2F", init: { method: "DELETE" }, status: 400 },
    { url: "/api/projects/ffffffffffff", init: { method: "DELETE" }, status: 404 },
    { url: "/api/tasks/..%2F..%2Fescape", status: 400 },
    { url: "/api/tasks/..%2F..%2Fescape/diff", status: 400 },
    { url: "/api/tasks/tnosuchtask/diff", status: 404 },
    { url: "/api/tasks/..%2F..%2Fescape/diffstat", status: 400 },
    { url: "/api/tasks/tnosuchtask/diffstat", status: 404 },
    { url: "/api/tasks/..%2Fx/stop", init: { method: "POST", headers: json, body: "{}" }, status: 400 },
    { url: "/api/uploads", init: { method: "POST", headers: json, body: JSON.stringify({ project: "../escape", name: "a.txt", data: "aGk=" }) }, status: 400 },
    { url: "/api/uploads", init: { method: "POST", headers: json, body: JSON.stringify({ project: "ffffffffffff", name: "a.txt", data: "aGk=" }) }, status: 404 },
  ];
  for (const item of cases) {
    const res = await fetch(`${server.url}${item.url}`, item.init);
    assert.equal(res.status, item.status, `${item.init?.method ?? "GET"} ${item.url}`);
    await res.body?.cancel();
  }

  assert.equal(settingsChanges.length, changesBefore, "no settings reached the provider");
  assert.equal(sent.length, sentBefore, "no message reached the provider");
  assert.deepEqual(fs.readdirSync(home).sort(), homeBefore, "nothing new under the foreman home");
  assert.equal(fs.existsSync(outside), false, "nothing outside the foreman home");
  assert.equal(fs.existsSync(path.join(home, "attachments", "ffffffffffff")), false);
});

test("GET /api/actions filters and keeps the newest last", async () => {
  const res = await fetch(`${server.url}/api/actions?limit=2`);
  assert.equal(res.status, 200);
  const list = (await res.json()) as Action[];
  assert.equal(list.length, 2);
  assert.ok(list[0].at <= list[1].at);

  const byKind = await fetch(`${server.url}/api/actions?kind=spec`);
  const specs = (await byKind.json()) as Action[];
  assert.ok(specs.length > 0);
  assert.ok(specs.every((action) => action.kind === "spec"));
});

test("unknown API paths are 404 JSON", async () => {
  const res = await fetch(`${server.url}/api/nope`);
  assert.equal(res.status, 404);
  const body = (await res.json()) as { error: string };
  assert.equal(typeof body.error, "string");
});

function artifactUrl(file: string): string {
  return `${server.url}/api/artifact?path=${encodeURIComponent(file)}`;
}

test("GET /api/artifact serves an artifact image with its own content type", async () => {
  const res = await fetch(artifactUrl(shot));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "image/png");
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.match(res.headers.get("content-length") ?? "", /^\d+$/);
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), pngBytes);
});

test("a symlink counts as the artifact it points at", async () => {
  const res = await fetch(artifactUrl(shotLink));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "image/png");
});

test("an image that no task lists is 404 JSON", async () => {
  const res = await fetch(artifactUrl(unlisted));
  assert.equal(res.status, 404);
  assert.match(res.headers.get("content-type") ?? "", /application\/json/);
  const body = (await res.json()) as { error: string };
  assert.match(body.error, /artifact/);
});

test("a listed file that is not an image is 404", async () => {
  const res = await fetch(artifactUrl(notes));
  assert.equal(res.status, 404);
  const body = (await res.json()) as { error: string };
  assert.match(body.error, /artifact/);
});

test("a relative artifact path is 404", async () => {
  const res = await fetch(artifactUrl("shot.png"));
  assert.equal(res.status, 404);
});

test("POST /api/projects registers a repository and DELETE forgets it without touching the folder", async () => {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foreman-http-project-")));
  const git = (...args: string[]): string =>
    execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@localhost", ...args], {
      cwd: repo,
      encoding: "utf8",
    });
  fs.writeFileSync(path.join(repo, "app.txt"), "one\n");
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "base");

  try {
    const res = await fetch(`${server.url}/api/projects`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "existing", path: repo }),
    });
    assert.equal(res.status, 200);
    const project = (await res.json()) as Project;
    assert.equal(project.root, repo);
    assert.equal(project.key, C.projectKey(repo));
    assert.equal(project.registered, true);
    assert.equal(project.active, false);

    const snapshot = (await (await fetch(`${server.url}/api/snapshot`)).json()) as Snapshot;
    assert.ok(snapshot.projects.some((item) => item.key === project.key && item.registered));

    const deleted = await fetch(`${server.url}/api/projects/${project.key}`, { method: "DELETE" });
    assert.equal(deleted.status, 200);
    const body = (await deleted.json()) as { ok: boolean; message: string };
    assert.equal(body.ok, true);
    assert.match(body.message, /Removed/);
    assert.ok(fs.existsSync(repo), "the folder is still there");

    const after = (await (await fetch(`${server.url}/api/snapshot`)).json()) as Snapshot;
    assert.equal(after.projects.some((item) => item.key === project.key), false);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("POST /api/projects answers 409 for a folder that is not a repository", async () => {
  const plain = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foreman-http-plain-")));
  try {
    const res = await fetch(`${server.url}/api/projects`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "existing", path: plain }),
    });
    assert.equal(res.status, 409);
    const body = (await res.json()) as { error: string };
    assert.match(body.error, /not a git repository yet/);
  } finally {
    fs.rmSync(plain, { recursive: true, force: true });
  }
});

test("DELETE /api/projects refuses a project with running builders", async () => {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foreman-http-busy-")));
  const git = (...args: string[]): string =>
    execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@localhost", ...args], {
      cwd: repo,
      encoding: "utf8",
    });
  fs.writeFileSync(path.join(repo, "app.txt"), "one\n");
  git("init", "-q");
  git("add", "-A");
  git("commit", "-qm", "base");

  const busyDir = path.join(home, "tasks", "tbusy");
  writeJson(path.join(busyDir, "meta.json"), {
    id: "tbusy",
    title: "Busy task",
    mode: "build",
    files: [],
    project: repo,
    depends_on: [],
    session: "ses_busy",
    created: new Date().toISOString(),
    state: "running",
    cwd: repo,
    branch: null,
    base: null,
  });

  try {
    const added = await fetch(`${server.url}/api/projects`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "existing", path: repo }),
    });
    assert.equal(added.status, 200);
    const project = (await added.json()) as Project;

    const deleted = await fetch(`${server.url}/api/projects/${project.key}`, { method: "DELETE" });
    assert.equal(deleted.status, 400);
    const body = (await deleted.json()) as { error: string };
    assert.match(body.error, /running builders/);
  } finally {
    fs.rmSync(busyDir, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("index.html is revalidated while hashed assets may stay cached", async () => {
  const dist = fs.mkdtempSync(path.join(os.tmpdir(), "foreman-http-dist-"));
  fs.mkdirSync(path.join(dist, "assets"), { recursive: true });
  fs.writeFileSync(path.join(dist, "index.html"), "<!doctype html><title>foreman</title>\n");
  fs.writeFileSync(path.join(dist, "assets", "app-abc12345.js"), "console.log(1);\n");
  const staticServer = await createServer({ port: 0, home, dist, watch: false, opus: fakeOpus(), services: createServiceStub() });
  try {
    const index = await fetch(`${staticServer.url}/`);
    assert.equal(index.status, 200);
    assert.match(index.headers.get("content-type") ?? "", /text\/html/);
    assert.equal(index.headers.get("cache-control"), "no-cache");

    // An unknown app route gets the same entry point, so the same rule.
    const route = await fetch(`${staticServer.url}/panes/builders`);
    assert.equal(route.status, 200);
    assert.equal(route.headers.get("cache-control"), "no-cache");

    const asset = await fetch(`${staticServer.url}/assets/app-abc12345.js`);
    assert.equal(asset.status, 200);
    assert.match(asset.headers.get("content-type") ?? "", /javascript/);
    assert.match(asset.headers.get("cache-control") ?? "", /max-age=31536000/);
  } finally {
    await staticServer.close();
    fs.rmSync(dist, { recursive: true, force: true });
  }
});

test("GET / without a built app shows the build hint", { skip: fs.existsSync(new URL("../dist", import.meta.url)) }, async () => {
  const res = await fetch(`${server.url}/`);
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.match(text, /npm run build/);
});

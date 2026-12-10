// The dashboard's HTTP server: the JSON API for the app, one SSE stream of
// live events, and the built app itself from web/dist.
//
// Bound to 127.0.0.1 only. Every request is checked against its Host header
// (DNS rebinding), every POST against its Content-Type and Origin, and bad
// input becomes a JSON { error } instead of a crash.
import fs from "node:fs";
import http from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as ops from "../../src/ops.js";
import * as core from "../../src/core.js";
import * as rules from "../../src/rules.js";
import type {
  Action,
  AddProjectRequest,
  OkResult,
  OpusEffort,
  OpusPermissionMode,
  ServerEvent,
} from "../shared/types.ts";
import { OPUS_EFFORTS, OPUS_MODELS, OPUS_PERMISSION_MODES, ROUTER_MODES } from "../shared/types.ts";
import type { RouterMode } from "../shared/types.ts";
import { createOpusManager } from "./opus.ts";
import type { OpusProvider, OpusSettings } from "./opus-stub.ts";
import { createProjects } from "./projects.ts";
import { ProjectsError } from "./projects.ts";
import { createServiceManager } from "./services.ts";
import type { ServiceProvider } from "./services.ts";
import { createStore } from "./store.ts";
import type { ActionQuery, Store } from "./store.ts";
import { createUploads, MAX_UPLOAD_BODY, UploadsError } from "./uploads.ts";

const DEFAULT_PORT = 4319;
const MAX_BODY = 1024 * 1024;
const DEV_ORIGIN = "http://localhost:5179";
const DIST = fileURLToPath(new URL("../dist", import.meta.url));

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
  ".webmanifest": "application/manifest+json",
};

const BUILD_HINT = "The foreman dashboard is not built yet.\n\nBuild the app with `cd web && npm run build`, then reload this page.\n";

const ACTIVE_BUILDERS = new Set(["running", "starting", "queued", "reviewing"]);

// Artifacts are the images a builder says it produced (done.json). Only these
// may be read through /api/artifact: they are the one way into the file system.
const ARTIFACT_TYPES = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);

// Ids from the URL end up in file paths, so their shape is checked first.
// A project key is core.projectKey: 12 hex characters. A task id is core's
// "t" + base36; a visual-review critic is "crit_" + the task id and rounds.
const PROJECT_KEY = /^[0-9a-f]{12}$/;
const TASK_ID = /^(?:t[0-9a-z]+|crit_[0-9a-z_]+)$/;

export interface ServerOptions {
  port?: number;
  home?: string;
  opus?: OpusProvider;
  services?: ServiceProvider;
  watch?: boolean;
  dist?: string; // the built app; default web/dist (tests point it elsewhere)
  gitTimeoutMs?: number; // deadline for one git read; tests shorten it
}

export interface ServerHandle {
  url: string;
  port: number;
  store: Store;
  close(): Promise<void>;
}

class HttpError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "HttpError";
    this.status = status;
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(text),
    "cache-control": "no-store",
  });
  res.end(text);
}

function sendText(res: ServerResponse, status: number, text: string): void {
  res.writeHead(status, {
    "content-type": "text/plain; charset=utf-8",
    "content-length": Buffer.byteLength(text),
    "cache-control": "no-store",
  });
  res.end(text);
}

// The app shell may change on any rebuild, so it is revalidated every time.
// Vite's hashed files under assets/ never change under the same name.
function cacheControlFor(file: string, root: string): string {
  if (path.basename(file) === "index.html") return "no-cache";
  const dirs = path.relative(root, file).split(path.sep);
  return dirs.includes("assets") ? "public, max-age=31536000, immutable" : "no-cache";
}

function realPath(file: string): string | null {
  try {
    return fs.realpathSync(file);
  } catch {
    return null;
  }
}

function isFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

// The file to serve for ?path=, or null when it is not an image that some
// builder listed as an artifact of its task. Symlinks are resolved on both
// sides, so an alias of a listed file counts and an alias of a file outside the
// list does not.
function artifactFile(store: Store, requested: string): { file: string; type: string } | null {
  if (!requested || !path.isAbsolute(requested)) return null;
  const ext = path.extname(requested).toLowerCase();
  if (!ARTIFACT_TYPES.has(ext)) return null;
  const wanted = realPath(requested);
  if (!wanted || !isFile(wanted)) return null;
  for (const builder of store.snapshot().builders) {
    for (const artifact of builder.artifacts) {
      if (realPath(artifact) === wanted) {
        return { file: wanted, type: MIME[ext] ?? "application/octet-stream" };
      }
    }
  }
  return null;
}

function sendArtifact(req: IncomingMessage, res: ServerResponse, file: string, type: string): void {
  fs.readFile(file, (error, data) => {
    if (error) {
      sendJson(res, 404, { error: "artifact not found" });
      return;
    }
    res.writeHead(200, {
      "content-type": type,
      "content-length": data.length,
      "cache-control": "no-store",
    });
    if (req.method === "HEAD") res.end();
    else res.end(data);
  });
}

function fail(res: ServerResponse, error: unknown): void {
  if (res.headersSent || res.writableEnded) {
    try {
      res.end();
    } catch {
      /* the socket is already gone */
    }
    return;
  }
  if (error instanceof HttpError) {
    sendJson(res, error.status, { error: error.message });
    return;
  }
  if (error instanceof UploadsError) {
    sendJson(res, error.status, { error: error.message });
    return;
  }
  const message = error instanceof Error ? error.message : String(error);
  sendJson(res, 500, { error: message || "internal error" });
}

// The 1 MB API limit, unless a route asks for more (uploads: 20 MB base64).
function readBody(req: IncomingMessage, maxBytes = MAX_BODY, status = 400): Promise<string> {
  const declared = Number(req.headers["content-length"]);
  const overLimit = new HttpError(status, `request body too large (limit ${Math.round(maxBytes / (1024 * 1024))} MB)`);
  if (Number.isFinite(declared) && declared > maxBytes) return Promise.reject(overLimit);
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    let settled = false;
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      fn();
    };
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      finish(() => {
        if (tooLarge) reject(overLimit);
        else resolve(Buffer.concat(chunks).toString("utf8"));
      });
    });
    req.on("error", (error) => finish(() => reject(error)));
  });
}

async function readJson(req: IncomingMessage, maxBytes = MAX_BODY, status = 400): Promise<Record<string, unknown>> {
  const text = await readBody(req, maxBytes, status);
  if (!text.trim()) return {};
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new HttpError(400, "invalid JSON body");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new HttpError(400, "JSON body must be an object");
  }
  return value as Record<string, unknown>;
}

function requiredText(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) throw new HttpError(400, `${name} is required`);
  return value;
}

function parseAddProject(body: Record<string, unknown>): AddProjectRequest {
  if (body.mode === "existing") {
    const projectPath = requiredText(body.path, "path");
    return body.init === true
      ? { mode: "existing", path: projectPath, init: true }
      : { mode: "existing", path: projectPath };
  }
  if (body.mode === "new") {
    const name = requiredText(body.name, "name");
    return typeof body.parent === "string" && body.parent.trim()
      ? { mode: "new", parent: body.parent, name }
      : { mode: "new", name };
  }
  throw new HttpError(400, 'mode must be "existing" or "new"');
}

// Attachment ids from a message body; an empty or missing list is no files.
function parseAttachmentIds(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item.trim())) {
    throw new HttpError(400, "attachments must be a list of upload ids");
  }
  return [...new Set((value as string[]).map((id) => id.trim()))];
}

function parseOpusSettings(body: Record<string, unknown>): OpusSettings {
  const settings: OpusSettings = {};
  if (body.model !== undefined) {
    if (typeof body.model !== "string" || !OPUS_MODELS.some((entry) => entry.id === body.model)) {
      throw new HttpError(400, `model must be one of ${OPUS_MODELS.map((entry) => entry.id).join(", ")}`);
    }
    settings.model = body.model;
  }
  if (body.effort !== undefined) {
    if (typeof body.effort !== "string" || !(OPUS_EFFORTS as readonly string[]).includes(body.effort)) {
      throw new HttpError(400, `effort must be one of ${OPUS_EFFORTS.join(", ")}`);
    }
    settings.effort = body.effort as OpusEffort;
  }
  if (body.permissionMode !== undefined) {
    if (
      typeof body.permissionMode !== "string" ||
      !(OPUS_PERMISSION_MODES as readonly string[]).includes(body.permissionMode)
    ) {
      throw new HttpError(400, `permissionMode must be one of ${OPUS_PERMISSION_MODES.join(", ")}`);
    }
    settings.permissionMode = body.permissionMode as OpusPermissionMode;
  }
  if (
    settings.model === undefined &&
    settings.effort === undefined &&
    settings.permissionMode === undefined
  ) {
    throw new HttpError(400, "model, effort or permissionMode is required");
  }
  return settings;
}

function parseActionsQuery(params: URLSearchParams): ActionQuery {
  const query: ActionQuery = {};
  const project = params.get("project");
  if (project) query.project = project;
  const task = params.get("task");
  if (task) query.task = task;
  const actor = params.get("actor");
  if (actor) query.actor = actor;
  const kind = params.get("kind");
  if (kind) query.kind = kind;
  const before = params.get("before");
  if (before !== null && before !== "") {
    const n = Number(before);
    if (!Number.isFinite(n)) throw new HttpError(400, "before must be epoch milliseconds");
    query.before = n;
  }
  const limit = params.get("limit");
  if (limit !== null && limit !== "") {
    const n = Number(limit);
    if (!Number.isFinite(n)) throw new HttpError(400, "limit must be a number");
    query.limit = n;
  }
  return query;
}

export async function createServer(options: ServerOptions = {}): Promise<ServerHandle> {
  // The Opus manager resolves a project key to its root through the store, so
  // the store is created first and handed in through this holder.
  let storeRef: Store | null = null;
  const opus: OpusProvider =
    options.opus ??
    createOpusManager({
      home: options.home,
      projectRoot: (project) => storeRef?.snapshot().projects.find((p) => p.key === project)?.root ?? null,
    });
  const services: ServiceProvider = options.services ?? createServiceManager();
  // The store exists but reads no project data yet: server.listen comes first,
  // so nothing on the disk can keep the dashboard from answering (a git child
  // inside ~/Documents stayed hung forever on a real launchd run).
  const store = createStore({
    home: options.home,
    opus,
    services,
    watch: options.watch,
    gitTimeoutMs: options.gitTimeoutMs,
    start: false,
  });
  storeRef = store;
  const projects = createProjects({ home: options.home });
  const uploads = createUploads({ home: options.home });
  const dist = path.resolve(options.dist ?? DIST);
  const sockets = new Set<ServerResponse>();
  let port = options.port ?? DEFAULT_PORT;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    store.close();
    throw new Error(`invalid port ${String(options.port)}`);
  }

  const allowedOrigins = (): Set<string> =>
    new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`, DEV_ORIGIN]);

  function assertPost(req: IncomingMessage): void {
    const contentType = String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
    if (contentType !== "application/json") throw new HttpError(415, "Content-Type must be application/json");
    const origin = req.headers.origin;
    if (origin && !allowedOrigins().has(origin)) throw new HttpError(403, "origin not allowed");
  }

  // The root of a project key from the request: 400 for a key that is not a
  // key, 404 for one the snapshot does not list.
  function projectRootOf(key: string): string {
    if (!PROJECT_KEY.test(key)) throw new HttpError(400, "bad project key");
    const root = store.snapshot().projects.find((project) => project.key === key)?.root;
    if (!root) throw new HttpError(404, `unknown project ${key}`);
    return root;
  }

  // ops errors are the planner's own words; show them as a 400.
  async function runOp(fn: () => Promise<string>): Promise<OkResult> {
    try {
      return { ok: true, message: await fn() };
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? error.message : String(error));
    }
  }

  // Opus failures (no claude, no project, no process) are the manager's words.
  async function runOpus(fn: () => Promise<string>): Promise<OkResult> {
    try {
      return { ok: true, message: await fn() };
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? error.message : String(error));
    }
  }

  function serveEvents(req: IncomingMessage, res: ServerResponse): void {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    const send = (event: ServerEvent): void => {
      if (res.writableEnded) return;
      try {
        res.write(`data: ${JSON.stringify(event)}\n\n`);
      } catch {
        /* the client went away between writes */
      }
    };
    send({ type: "snapshot", data: store.snapshot() });
    const unsubscribe = store.subscribe(send);
    const ping = setInterval(() => {
      if (res.writableEnded) return;
      try {
        res.write(": ping\n\n");
      } catch {
        /* the client went away */
      }
    }, 15_000);
    ping.unref?.();
    sockets.add(res);
    let cleaned = false;
    const cleanup = (): void => {
      if (cleaned) return;
      cleaned = true;
      clearInterval(ping);
      unsubscribe();
      sockets.delete(res);
    };
    req.on("close", cleanup);
    req.on("error", cleanup);
    res.on("close", cleanup);
    res.on("error", cleanup);
  }

  function serveStatic(req: IncomingMessage, res: ServerResponse, pathname: string): void {
    if (!fs.existsSync(dist)) {
      if (pathname === "/" || pathname === "") {
        sendText(res, 200, BUILD_HINT);
        return;
      }
      sendText(res, 404, "Not found\n");
      return;
    }

    let decoded: string;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      throw new HttpError(400, "bad path");
    }
    const root = path.resolve(dist);
    const target = path.resolve(root, "." + path.posix.normalize("/" + decoded));
    if (target !== root && !target.startsWith(root + path.sep)) throw new HttpError(403, "forbidden path");

    let file = target;
    let stat: fs.Stats | null = null;
    try {
      stat = fs.statSync(file);
    } catch {
      stat = null;
    }
    if (!stat || !stat.isFile()) {
      // No directory listing; an unknown app route gets the SPA entry point.
      const index = path.join(root, "index.html");
      if (!fs.existsSync(index)) {
        sendText(res, 404, "Not found\n");
        return;
      }
      file = index;
    }

    fs.readFile(file, (error, data) => {
      if (error) {
        sendText(res, 500, "could not read file\n");
        return;
      }
      const type = MIME[path.extname(file).toLowerCase()] ?? "application/octet-stream";
      res.writeHead(200, {
        "content-type": type,
        "content-length": data.length,
        "cache-control": cacheControlFor(file, root),
      });
      if (req.method === "HEAD") res.end();
      else res.end(data);
    });
  }

  async function handleApi(req: IncomingMessage, res: ServerResponse, method: string, url: URL): Promise<void> {
    let parts: string[];
    try {
      parts = url.pathname.split("/").filter(Boolean).map((part) => decodeURIComponent(part));
    } catch {
      throw new HttpError(400, "bad path");
    }
    const area = parts[1] ?? "";
    const id = parts[2] ?? "";
    const action = parts[3] ?? "";

    if (area === "artifact" && parts.length === 2) {
      if (method !== "GET" && method !== "HEAD") throw new HttpError(405, `method ${method} not allowed`);
      const found = artifactFile(store, url.searchParams.get("path") ?? "");
      if (!found) throw new HttpError(404, "artifact not found");
      sendArtifact(req, res, found.file, found.type);
      return;
    }

    if (area === "snapshot" && parts.length === 2) {
      if (method !== "GET") throw new HttpError(405, `method ${method} not allowed`);
      sendJson(res, 200, store.snapshot());
      return;
    }

    if (area === "events" && parts.length === 2) {
      if (method !== "GET") throw new HttpError(405, `method ${method} not allowed`);
      serveEvents(req, res);
      return;
    }

    if (area === "actions" && parts.length === 2) {
      if (method !== "GET") throw new HttpError(405, `method ${method} not allowed`);
      const query = parseActionsQuery(url.searchParams);
      const fromStore = store.actions(query);
      // Opus actions live only in the manager (its session files). A fresh
      // page gets them here; live ones arrive on the event stream.
      const maybeActions = (opus as { actions?: (q: ActionQuery) => Action[] }).actions;
      const fromOpus =
        typeof maybeActions === "function"
          ? (() => {
              try {
                return maybeActions.call(opus, query);
              } catch {
                return [];
              }
            })()
          : [];
      const seen = new Set(fromStore.map((action) => action.id));
      const merged = [...fromStore, ...fromOpus.filter((action) => !seen.has(action.id))].sort(
        (a, b) => a.at - b.at,
      );
      const wanted = Math.trunc(query.limit ?? 200);
      const limit = Math.min(Math.max(Number.isFinite(wanted) ? wanted : 200, 1), 1000);
      sendJson(res, 200, merged.slice(-limit));
      return;
    }

    if (area === "router" && parts.length === 2) {
      if (method === "GET") {
        sendJson(res, 200, core.routerState());
        return;
      }
      if (method !== "POST") throw new HttpError(405, `method ${method} not allowed`);
      assertPost(req);
      const body = await readJson(req);
      if (typeof body.mode !== "string" || !ROUTER_MODES.includes(body.mode as RouterMode)) {
        throw new HttpError(400, `mode must be one of ${ROUTER_MODES.join(", ")}`);
      }
      sendJson(res, 200, core.setRouterMode(body.mode));
      return;
    }

    if (area === "uploads" && parts.length === 2) {
      if (method !== "POST") throw new HttpError(405, `method ${method} not allowed`);
      assertPost(req);
      const body = await readJson(req, MAX_UPLOAD_BODY, 413);
      const project = requiredText(body.project, "project");
      projectRootOf(project);
      const name = requiredText(body.name, "name");
      const type = typeof body.type === "string" && body.type.trim() ? body.type.trim() : "application/octet-stream";
      const data = requiredText(body.data, "data");
      sendJson(res, 200, uploads.save(project, name, type, data));
      return;
    }

    if (area === "projects" && parts.length === 2) {
      if (method !== "POST") throw new HttpError(405, `method ${method} not allowed`);
      assertPost(req);
      const body = await readJson(req);
      const request = parseAddProject(body);
      const entry = (() => {
        try {
          return projects.add(request);
        } catch (error) {
          if (error instanceof ProjectsError) throw new HttpError(error.status, error.message);
          throw error;
        }
      })();
      store.refresh();
      const project = store.snapshot().projects.find((item) => item.root === entry.root);
      if (!project) throw new HttpError(500, "the project was registered but did not appear in the snapshot");
      sendJson(res, 200, project);
      return;
    }

    // Project rules: <root>/.foreman/rules.md, prepended to every builder's
    // first message in that project. The key resolves through the snapshot,
    // like the Opus manager's project roots.
    if (area === "projects" && id && action === "rules" && parts.length === 4) {
      const root = projectRootOf(id);
      if (method === "GET") {
        sendJson(res, 200, rules.readRules(root));
        return;
      }
      if (method !== "POST") throw new HttpError(405, `method ${method} not allowed`);
      assertPost(req);
      const body = await readJson(req);
      if (typeof body.text !== "string") throw new HttpError(400, "text must be a string");
      try {
        sendJson(res, 200, rules.writeRules(root, body.text));
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : String(error));
      }
      return;
    }

    if (area === "projects" && id) {
      if (method !== "DELETE" || parts.length !== 3) throw new HttpError(404, "not found");
      projectRootOf(id);
      const busy = store
        .snapshot()
        .builders.some((builder) => builder.project === id && ACTIVE_BUILDERS.has(builder.state));
      if (busy) throw new HttpError(400, "project has running builders; stop them before forgetting it");
      const removed = projects.remove(id);
      store.refresh();
      const result: OkResult = {
        ok: true,
        message: removed
          ? `Removed ${path.basename(removed.root)} from the registry.`
          : "The project was not registered.",
      };
      sendJson(res, 200, result);
      return;
    }

    if (area === "tasks" && id) {
      if (!TASK_ID.test(id)) throw new HttpError(400, "bad task id");
      if (method === "GET" && !action && parts.length === 3) {
        const detail = store.detail(id);
        if (!detail) throw new HttpError(404, `unknown task ${id}`);
        sendJson(res, 200, detail);
        return;
      }
      if (method === "GET" && action === "diff" && parts.length === 4) {
        // Only a task the dashboard shows; its meta names the folders git runs in.
        if (!store.snapshot().builders.some((builder) => builder.id === id)) {
          throw new HttpError(404, `unknown task ${id}`);
        }
        const diff = await store.taskDiff(id);
        if (!diff) throw new HttpError(404, `unknown task ${id}`);
        sendJson(res, 200, diff);
        return;
      }
      if (method === "GET" && action === "diffstat" && parts.length === 4) {
        // The same rule as the diff: only a task the dashboard shows.
        if (!store.snapshot().builders.some((builder) => builder.id === id)) {
          throw new HttpError(404, `unknown task ${id}`);
        }
        const stat = await store.taskDiffStat(id);
        if (!stat) throw new HttpError(404, `unknown task ${id}`);
        sendJson(res, 200, stat);
        return;
      }
      if (method === "POST" && action && parts.length === 4) {
        assertPost(req);
        const body = await readJson(req);
        switch (action) {
          case "stop":
            sendJson(res, 200, await runOp(() => ops.stop({ task: id, by: "USER" })));
            return;
          case "message": {
            const text = requiredText(body.text, "text");
            sendJson(res, 200, await runOp(() => ops.message({ task: id, text, by: "USER" })));
            return;
          }
          case "answer": {
            const questionId = requiredText(body.questionId, "questionId");
            const text = requiredText(body.text, "text");
            sendJson(res, 200, await runOp(() => ops.answer({ task: id, questionId, text, by: "USER" })));
            return;
          }
          case "merge": {
            const squash = body.squash === true;
            sendJson(res, 200, await runOp(() => ops.merge({ taskIds: [id], squash, by: "USER" })));
            return;
          }
          case "discard":
            sendJson(res, 200, await runOp(() => ops.discard({ task: id, by: "USER" })));
            return;
          default:
            throw new HttpError(404, "not found");
        }
      }
      if (method === "GET" || method === "POST") throw new HttpError(404, "not found");
      throw new HttpError(405, `method ${method} not allowed`);
    }

    if (area === "opus" && id) {
      projectRootOf(id);
      if (method === "GET" && action === "sessions" && parts.length === 4) {
        sendJson(res, 200, opus.sessions(id));
        return;
      }
      if (method === "POST" && action && parts.length === 4) {
        assertPost(req);
        const body = await readJson(req);
        switch (action) {
          case "message": {
            const text = requiredText(body.text, "text");
            const ids = parseAttachmentIds(body.attachments);
            const attachments = ids.length > 0 ? uploads.resolve(id, ids) : [];
            sendJson(res, 200, await runOpus(() => opus.send(id, text, attachments)));
            return;
          }
          case "settings": {
            const settings = parseOpusSettings(body);
            sendJson(res, 200, await runOpus(() => opus.setSettings(id, settings)));
            return;
          }
          case "new":
            sendJson(res, 200, await runOpus(() => opus.newSession(id)));
            return;
          case "interrupt":
            sendJson(res, 200, await runOpus(() => opus.interrupt(id)));
            return;
          default:
            throw new HttpError(404, "not found");
        }
      }
      if (method === "GET" || method === "POST") throw new HttpError(404, "not found");
      throw new HttpError(405, `method ${method} not allowed`);
    }

    if (area === "permissions" && id) {
      if (method !== "POST" || parts.length !== 3) throw new HttpError(404, "not found");
      assertPost(req);
      const body = await readJson(req);
      if (typeof body.allow !== "boolean") throw new HttpError(400, "allow must be true or false");
      const message = typeof body.message === "string" && body.message ? body.message : undefined;
      sendJson(res, 200, await runOpus(() => opus.resolvePermission(id, body.allow === true, message)));
      return;
    }

    throw new HttpError(404, "not found");
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const host = String(req.headers.host ?? "");
      if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) {
        throw new HttpError(403, "forbidden host");
      }
      const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
      const method = (req.method ?? "GET").toUpperCase();
      if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
        await handleApi(req, res, method, url);
        return;
      }
      if (method !== "GET" && method !== "HEAD") throw new HttpError(405, `method ${method} not allowed`);
      serveStatic(req, res, url.pathname);
    } catch (error) {
      fail(res, error);
    }
  }

  const server = http.createServer((req, res) => {
    // A client that hangs up mid-request must not take the process with it.
    req.on("error", () => {});
    res.on("error", () => {});
    void handle(req, res);
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = (): void => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, "127.0.0.1");
  });

  const address = server.address();
  if (address && typeof address === "object") port = (address as AddressInfo).port;

  // Listening first, project data second: a refresh can take as long as one git
  // read, but the page and the API answer from the start.
  store.start();

  // Only now that the dashboard is listening: starting the OpenCode service can
  // take a moment and must not run for a port that was rejected above.
  void services.start().catch(() => {
    /* the dashboard still works while the service is unavailable */
  });

  return {
    url: `http://127.0.0.1:${port}`,
    port,
    store,
    close(): Promise<void> {
      store.close();
      try {
        services.close();
      } catch {
        /* already closed */
      }
      // The manager owns child processes; give it a chance to stop them.
      const maybeClose = (opus as { close?: () => Promise<void> }).close;
      const opusClosed = typeof maybeClose === "function" ? maybeClose.call(opus) : Promise.resolve();
      for (const res of sockets) {
        try {
          res.end();
        } catch {
          /* already closed */
        }
      }
      sockets.clear();
      const serverClosed = new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        });
        server.closeAllConnections();
      });
      return Promise.all([opusClosed, serverClosed]).then(() => undefined);
    },
  };
}

// Turn the foreman log (~/.foreman/log.jsonl) into Action rows.
//
// Pure: it takes the file's text plus a project lookup and returns data.
// One Action per log line, oldest first, never throws on a bad line.
import type { Action, ActionKind, ActionStatus, Actor, ProjectKey } from "../../shared/types.ts";

const TITLE_MAX = 160;

// Names that are not task ids in the log's from/to fields.
const NON_TASK = new Set(["OPUS", "USER", "PLAN", "FOREMAN"]);

// Every kind written by src/core.js and src/server.js, mapped to the Action
// kind the dashboard renders. Anything else falls back to `text`.
const KINDS: Record<string, ActionKind> = {
  spec: "spec",
  question: "question",
  answer: "answer",
  reply: "reply",
  note: "note",
  progress: "progress",
  done: "done",
  start: "progress",
  plan: "note",
  plan_step: "note",
  merged: "merge",
  merge: "merge",
  discarded: "discard",
  discard: "discard",
  stopped: "stop",
  stop: "stop",
  stalled: "error",
  claim: "note",
  default: "answer",
};

type Rec = Record<string, unknown>;

function isRec(v: unknown): v is Rec {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function toMs(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v) {
    const n = Date.parse(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function clip(s: string, max: number): string {
  const flat = s.replace(/\s+$/, "");
  return flat.length > max ? flat.slice(0, Math.max(0, max - 1)) + "…" : flat;
}

function firstLine(s: string, max = TITLE_MAX): string {
  for (const line of s.split("\n")) {
    const t = line.trim();
    if (t) return clip(t, max);
  }
  return "";
}

function restOf(s: string): string | undefined {
  const lines = s.split("\n");
  const i = lines.findIndex((l) => l.trim());
  if (i < 0) return undefined;
  const rest = lines.slice(i + 1).join("\n").trim();
  return rest ? rest : undefined;
}

function isTaskId(id: string): boolean {
  return Boolean(id) && !NON_TASK.has(id.toUpperCase());
}

// OPUS -> opus, USER -> you, PLAN -> foreman, a task id -> builder:<id>.
function actorOf(id: string): Actor {
  if (!id) return "foreman";
  const upper = id.toUpperCase();
  if (upper === "OPUS") return "opus";
  if (upper === "USER") return "you";
  if (upper === "PLAN" || upper === "FOREMAN") return "foreman";
  return `builder:${id}`;
}

export function parseForemanLog(
  raw: string,
  projectOf: (task: string) => ProjectKey | null,
  keyOf?: (root: string) => ProjectKey,
): Action[] {
  const actions: Action[] = [];
  const lines = raw.split("\n");

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index].trim();
    if (!line) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRec(parsed)) continue;

    const at = toMs(parsed.t);
    if (at === null) continue;

    const kindRaw = str(parsed.kind);
    const kind = KINDS[kindRaw] ?? "text";
    const text = str(parsed.text);
    const from = str(parsed.from);
    const to = str(parsed.to);
    const taskSide = [from, to].find(isTaskId) ?? null;

    let project = "";
    if (taskSide) {
      try {
        project = projectOf(taskSide) ?? "";
      } catch {
        project = "";
      }
    }
    if (!project) {
      const root = str(parsed.project);
      if (root && keyOf) project = keyOf(root);
    }

    let actor: Actor = actorOf(from);
    let targetOverride: Actor | null = null;
    let status: ActionStatus = kindRaw === "question" ? "waiting" : "ok";
    let title = firstLine(text);
    let output = restOf(text);

    switch (kindRaw) {
      case "start":
        // A builder picking up its task; Opus reported it.
        actor = "foreman";
        title = "started";
        output = text ? text : undefined;
        break;
      case "stalled":
        // A builder that stopped making steps: the user must see this.
        actor = "foreman";
        status = "error";
        break;
      case "claim": {
        const paths = text.split(",").map((s) => s.trim()).filter(Boolean);
        actor = actorOf(from);
        targetOverride = "foreman";
        title = `claimed ${paths.length} file${paths.length === 1 ? "" : "s"}`;
        output = text ? text : undefined;
        break;
      }
      case "default":
        // Nobody answered, so the builder's own default was applied.
        actor = "foreman";
        if (taskSide) targetOverride = actorOf(taskSide);
        break;
      case "plan":
      case "plan_step":
        // Plan entries go to PLAN, not to a builder.
        actor = "opus";
        break;
      default:
        break;
    }

    const action: Action = {
      id: `log:${index}:${str(parsed.t)}`,
      at,
      project,
      actor,
      kind,
      title,
      status,
    };
    const target: Actor | undefined = targetOverride ?? (to ? actorOf(to) : undefined);
    if (target) action.target = target;
    if (taskSide) action.task = taskSide;
    if (output) action.output = output;
    actions.push(action);
  }

  // The log is append-only, so file order is already oldest first. Sort to
  // stay right even when a line was written by a clock that went backwards.
  return actions.sort((a, b) => a.at - b.at);
}

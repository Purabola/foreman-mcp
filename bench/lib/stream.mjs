// Reading the orchestrator's stream-json output: which lines to keep on disk,
// and what the stream says about the agents a run started.
//
// A stream_event line carries a partial message delta. Those are big and
// mostly redundant (the finished `assistant` line repeats them), so only the
// framing events are kept: message_start, the first content_block_delta of
// each message, message_delta and message_stop.
import { SUBAGENT_TOOLS } from "./arms.mjs";

const KEPT_STREAM_EVENTS = new Set(["message_start", "message_delta", "message_stop"]);
const SUBAGENT = new Set(SUBAGENT_TOOLS);

export class StreamFilter {
  constructor() {
    this.sawDelta = false;
  }

  // True when this line goes to raw/stream.jsonl.
  keep(obj) {
    if (!obj || obj.type !== "stream_event") return true;
    const event = obj.event;
    const type = typeof event?.type === "string" ? event.type : "";
    if (type === "message_start") {
      this.sawDelta = false;
      return true;
    }
    if (type === "content_block_delta") {
      if (this.sawDelta) return false;
      this.sawDelta = true;
      return true;
    }
    return KEPT_STREAM_EVENTS.has(type);
  }
}

// ── agents the run started (arm C) ──
//
// Claude Code 2.1.330 names the subagent tool "Task"; other builds call it
// "Agent". Both are the same thing here: a launch is a tool_use whose name is
// either, and its tool_use id is what ties it to the report.
//
// The CLI reports a background agent launch as that tool's result text:
// "Async agent launched successfully. ... The agent is working in the
// background. You will be notified automatically when it completes." The
// completion arrives as a user message holding a <task-notification> block
// whose <tool-use-id> names the launching tool call.

const BACKGROUND_LAUNCH = /Async agent launched|working in the background|runs in the background/i;
const TASK_NOTIFICATION = /<task-notification>/;
const TOOL_USE_ID = /<tool-use-id>\s*([^<\s]+)\s*<\/tool-use-id>/;

export function launchText(text) {
  return typeof text === "string" && BACKGROUND_LAUNCH.test(text);
}

function blocksOf(content) {
  if (typeof content === "string") return [{ type: "text", text: content }];
  return Array.isArray(content) ? content : [];
}

function textOf(block) {
  if (!block || typeof block !== "object") return "";
  if (typeof block.text === "string") return block.text;
  if (Array.isArray(block.content)) {
    return block.content.map((inner) => (typeof inner === "string" ? inner : textOf(inner))).join("\n");
  }
  return "";
}

export class AgentTracker {
  constructor() {
    this.started = new Map();  // tool_use id -> { background: bool, done: bool }
  }

  // Feed one parsed stream line. Unknown shapes are ignored.
  add(obj) {
    if (!obj || typeof obj !== "object") return;
    if (obj.type === "assistant") {
      for (const block of blocksOf(obj.message?.content)) {
        if (!block || block.type !== "tool_use") continue;
        if (!SUBAGENT.has(block.name)) continue;
        if (typeof block.id !== "string") continue;
        if (!this.started.has(block.id)) this.started.set(block.id, { background: false, done: false });
      }
      return;
    }
    if (obj.type === "user") {
      for (const block of blocksOf(obj.message?.content)) {
        if (!block || block.type !== "tool_result") {
          // A task notification can arrive as plain text content.
          const text = textOf(block);
          if (text) this.noteNotification(text);
          continue;
        }
        const text = textOf(block);
        const id = typeof block.tool_use_id === "string" ? block.tool_use_id : "";
        const entry = id ? this.started.get(id) : undefined;
        if (entry && launchText(text)) {
          entry.background = true;
          continue;
        }
        if (entry) {
          entry.done = true;
          continue;
        }
        if (text) this.noteNotification(text);
      }
    }
  }

  noteNotification(text) {
    if (!TASK_NOTIFICATION.test(text)) return;
    const match = TOOL_USE_ID.exec(text);
    const entry = match ? this.started.get(match[1]) : undefined;
    if (entry) entry.done = true;
  }

  // Launches with no report back: a foreground subagent call still running, or
  // a background agent that has not sent its task notification yet.
  pending() {
    const ids = [];
    for (const [id, entry] of this.started) if (!entry.done) ids.push(id);
    return ids;
  }
}

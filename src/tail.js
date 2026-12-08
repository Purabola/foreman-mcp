#!/usr/bin/env node
// `foreman tail` — live chat view of everything Opus and the builders say.
// `foreman status` — one line per open task.
import fs from "node:fs";
import * as C from "./core.js";

const cmd = process.argv[2] || "tail";
const COLORS = [36, 33, 35, 32, 34, 91, 96, 93];
const color = (s, c) => (process.stdout.isTTY ? `\x1b[${c}m${s}\x1b[0m` : s);
const taskColor = {};
const colorFor = (id) => id === "OPUS" ? 1 : (taskColor[id] ??= COLORS[Object.keys(taskColor).length % COLORS.length]);
const titles = {};
const name = (id) => id === "OPUS" ? "OPUS" : `${id}${(titles[id] ??= C.meta(id)?.title) ? ` [${titles[id].slice(0, 24)}]` : ""}`;
const ICON = { spec: "📋 spec", question: "❓ asks", answer: "💬 answers", progress: "… progress", done: "✅ done",
  reply: "↩ follow-up", claim: "🔒 claims", merged: "🔀 merged", discarded: "🗑 discarded", stopped: "⛔ stopped", default: "⚠ default" };

function print(line) {
  let e; try { e = JSON.parse(line); } catch { return; }
  const t = e.t.slice(11, 19);
  const who = color(name(e.from), colorFor(e.from)) + (e.to && e.kind !== "progress" ? ` → ${color(name(e.to), colorFor(e.to))}` : "");
  const body = e.kind === "progress" ? e.text : "\n    " + e.text.split("\n").slice(0, 20).join("\n    ");
  console.log(`${color(t, 90)} ${who} ${ICON[e.kind] || e.kind}: ${body}`);
}

if (cmd === "status") {
  C.sweepExits();
  for (const t of C.allTasks().filter((t) => !["merged", "discarded"].includes(t.state)))
    console.log(`${t.id}  ${t.state.padEnd(8)} ${t.mode.padEnd(5)} $${C.events(t.id).cost.toFixed(4)}  ${t.title}  — ${t.progress || ""}`);
} else {
  const n = Number(process.argv[3] || 30);
  if (!fs.existsSync(C.LOG)) fs.writeFileSync(C.LOG, "");
  const lines = fs.readFileSync(C.LOG, "utf8").split("\n").filter(Boolean);
  lines.slice(-n).forEach(print);
  let pos = fs.statSync(C.LOG).size;
  console.log(color("── watching (Ctrl-C to quit) ──", 90));
  fs.watchFile(C.LOG, { interval: 500 }, (cur) => {
    if (cur.size < pos) pos = 0;
    if (cur.size === pos) return;
    const buf = Buffer.alloc(cur.size - pos);
    const fd = fs.openSync(C.LOG, "r"); fs.readSync(fd, buf, 0, buf.length, pos); fs.closeSync(fd);
    pos = cur.size;
    buf.toString("utf8").split("\n").filter(Boolean).forEach(print);
  });
}

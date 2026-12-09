// Hidden checks of the fixture task: add() through its module.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const arg = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : null; };
const ws = arg("--ws"); const out = arg("--out");
const started = Date.now();
const tests = [];
let mod = null;
try { mod = await import(pathToFileURL(path.join(ws, "src", "add.js")).href); } catch (e) { mod = null; }
const check = (id, group, fn) => {
  try { fn(); tests.push({ id, title: id, group, status: "passed", error: null }); }
  catch (e) { tests.push({ id, title: id, group, status: "failed", error: String(e.message) }); }
};
check("sum", "math", () => { if (mod?.add(2, 3) !== 5) throw new Error("add(2,3) != 5"); });
check("negative", "math", () => { if (mod?.add(-1, 1) !== 0) throw new Error("add(-1,1) != 0"); });
check("float", "edge", () => { if (Math.abs(mod?.add(0.1, 0.2) - 0.3) > 1e-9) throw new Error("float"); });
const passed = tests.filter((t) => t.status === "passed").length;
fs.writeFileSync(out, JSON.stringify({ total: tests.length, passed, failed: tests.length - passed, passRate: passed / tests.length,
  durationMs: Date.now() - started, buildOk: Boolean(mod), tests, shots: [] }, null, 2));

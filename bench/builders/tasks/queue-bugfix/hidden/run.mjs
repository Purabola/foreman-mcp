#!/usr/bin/env node
// Hidden checks for bench task queue-bugfix.
//   node hidden/run.mjs --ws <project dir> --out <result.json> [--shots <dir>]
// Builds the project (npm run build), then runs the checks in hidden/checks.mjs
// in a child process against <ws>/dist/src/index.js. A check that hangs or
// crashes its child is marked failed and the remaining checks run in a new child.
// Only writes build output under --ws; scratch files go to the OS temp dir.

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CHECK_TIMEOUT_MS, CHECKS } from "./checks.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const BUILD_TIMEOUT_MS = 90_000;
const TOTAL_BUDGET_MS = 160_000;
const STALL_MS = CHECK_TIMEOUT_MS + 3_000;

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) args[key] = true;
      else {
        args[key] = next;
        i++;
      }
    }
  }
  return args;
}

function killTree(child) {
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    try {
      child.kill("SIGKILL");
    } catch {}
  }
}

function runBuild(ws) {
  return new Promise((resolveBuild) => {
    const child = spawn("npm", ["run", "build"], {
      cwd: ws,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, CI: "1", npm_config_update_notifier: "false" },
    });
    let output = "";
    const onData = (d) => {
      output = (output + d.toString()).slice(-4_000);
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, BUILD_TIMEOUT_MS);
    child.on("error", (err) => {
      clearTimeout(timer);
      resolveBuild({ ok: false, output: `${output}\n${err.message}` });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolveBuild({
        ok: code === 0 && !timedOut,
        output: timedOut ? `${output}\nbuild timed out after ${BUILD_TIMEOUT_MS} ms` : output,
      });
    });
  });
}

/** Runs checks from index `from` in one child; resolves with the results it reported. */
function runChild(libUrl, scratch, from, deadline) {
  return new Promise((resolveChild) => {
    const child = spawn(process.execPath, [join(HERE, "checks.mjs"), libUrl, scratch, String(from)], {
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const results = [];
    let buf = "";
    let stderr = "";
    let reason = null;
    let stallTimer;
    const armStall = () => {
      clearTimeout(stallTimer);
      const ms = Math.max(1_000, Math.min(STALL_MS, deadline - Date.now()));
      stallTimer = setTimeout(() => {
        reason = Date.now() >= deadline ? "hidden-check time budget exhausted" : `check hung for over ${STALL_MS} ms`;
        killTree(child);
      }, ms);
    };
    armStall();
    child.stdout.on("data", (d) => {
      buf += d.toString();
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        try {
          const r = JSON.parse(line);
          if (typeof r.i === "number") {
            results.push(r);
            armStall();
          }
        } catch {}
      }
    });
    child.stderr.on("data", (d) => {
      stderr = (stderr + d.toString()).slice(-2_000);
    });
    child.on("error", (err) => {
      reason = reason ?? err.message;
    });
    child.on("close", (code, signal) => {
      clearTimeout(stallTimer);
      if (!reason && (code !== 0 || signal)) reason = `checks process exited (code ${code}, signal ${signal})`;
      resolveChild({ results, reason, stderr });
    });
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.ws || !args.out) {
    console.error("usage: node hidden/run.mjs --ws <project dir> --out <result.json> [--shots <dir>]");
    process.exit(2);
  }
  const ws = resolve(String(args.ws));
  const out = resolve(String(args.out));
  const started = Date.now();
  const deadline = started + TOTAL_BUDGET_MS;

  const build = await runBuild(ws);
  const libPath = join(ws, "dist", "src", "index.js");
  const byIndex = new Map();

  if (!existsSync(libPath)) {
    const why = `build produced no dist/src/index.js: ${build.output.slice(-800)}`;
    CHECKS.forEach((_, i) => byIndex.set(i, { status: "failed", error: why }));
  } else {
    const scratch = await mkdtemp(join(tmpdir(), "queue-bugfix-hidden-"));
    const libUrl = pathToFileURL(libPath).href;
    try {
      let next = 0;
      while (next < CHECKS.length) {
        if (Date.now() >= deadline) {
          for (let i = next; i < CHECKS.length; i++) {
            byIndex.set(i, { status: "failed", error: "not run: hidden-check time budget exhausted" });
          }
          break;
        }
        const { results, reason, stderr } = await runChild(libUrl, scratch, next, deadline);
        for (const r of results) byIndex.set(r.i, { status: r.status === "passed" ? "passed" : "failed", error: r.error ?? null });
        const last = results.length ? results[results.length - 1].i : next - 1;
        next = last + 1;
        if (next < CHECKS.length && !byIndex.has(next)) {
          const tail = stderr.trim().split("\n").slice(-3).join(" | ");
          byIndex.set(next, { status: "failed", error: `${reason ?? "checks process stopped"}${tail ? `: ${tail}` : ""}`.slice(0, 600) });
          next++;
        }
      }
    } finally {
      await rm(scratch, { recursive: true, force: true }).catch(() => {});
    }
  }

  const tests = CHECKS.map((c, i) => {
    const r = byIndex.get(i) ?? { status: "failed", error: "not run" };
    return { id: c.id, title: c.title, group: c.group, status: r.status, error: r.error };
  });
  const passed = tests.filter((t) => t.status === "passed").length;
  const result = {
    total: tests.length,
    passed,
    failed: tests.length - passed,
    passRate: tests.length ? passed / tests.length : 0,
    durationMs: Date.now() - started,
    buildOk: build.ok,
    ...(build.ok ? {} : { buildOutput: build.output.slice(-2_000) }),
    tests,
    shots: [],
  };
  await mkdir(dirname(out), { recursive: true });
  await writeFile(out, JSON.stringify(result, null, 2) + "\n");
  console.log(`queue-bugfix hidden: ${passed}/${tests.length} passed (build ${build.ok ? "ok" : "FAILED"}) in ${result.durationMs} ms`);
}

main().catch(async (err) => {
  console.error(err?.stack ?? err);
  process.exit(1);
});

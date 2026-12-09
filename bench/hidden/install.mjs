#!/usr/bin/env node
// Installs the hidden suite where grading runs it.
//
//   node bench/hidden/install.mjs [--dest <dir>]
//
// Default destination: $BENCH_HIDDEN_DIR, else ~/.foreman-bench/hidden.
// Copies the suite (without node_modules / test output), then provides its
// dependencies by cloning bench/hidden/node_modules when present, or by
// running npm ci with browser downloads disabled. Idempotent: an existing
// copy at the destination is replaced.

import { spawnSync } from "node:child_process";
import { cp, mkdir, readdir, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SUITE_DIR = dirname(fileURLToPath(import.meta.url));

const EXCLUDED = new Set(["node_modules", "test-results", "playwright-report", ".DS_Store"]);

const USAGE = "usage: node install.mjs [--dest <dir>]";

function parseArgs(argv) {
  let dest = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dest") {
      dest = argv[++i];
      if (!dest) throw new Error(`missing value for --dest\n${USAGE}`);
    } else if (arg === "--help" || arg === "-h") {
      console.log(USAGE);
      process.exit(0);
    } else {
      throw new Error(`unknown argument ${arg}\n${USAGE}`);
    }
  }
  return dest;
}

async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

function run(command, args, options) {
  return spawnSync(command, args, { encoding: "utf8", stdio: "inherit", ...options });
}

async function copySuite(dest) {
  let copied = 0;
  for (const entry of await readdir(SUITE_DIR, { withFileTypes: true })) {
    if (EXCLUDED.has(entry.name)) continue;
    await cp(join(SUITE_DIR, entry.name), join(dest, entry.name), {
      recursive: true,
      preserveTimestamps: true,
    });
    copied++;
  }
  return copied;
}

async function installDependencies(dest) {
  const sourceModules = join(SUITE_DIR, "node_modules");
  const destModules = join(dest, "node_modules");

  if (await exists(sourceModules)) {
    // cp -c clones files on APFS: instant and cheap for node_modules.
    let cloned = run("cp", ["-c", "-R", sourceModules, destModules]);
    if (cloned.error || cloned.status !== 0) {
      await rm(destModules, { recursive: true, force: true });
      cloned = run("cp", ["-R", sourceModules, destModules]);
    }
    if (!cloned.error && cloned.status === 0) return "cloned from bench/hidden/node_modules";
    throw new Error(`could not copy node_modules into ${dest}`);
  }

  const installed = run("npm", ["ci"], {
    cwd: dest,
    env: { ...process.env, PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1" },
  });
  if (installed.error || installed.status !== 0) throw new Error(`npm ci failed in ${dest}`);
  return "npm ci (browser download disabled)";
}

async function main() {
  const destArg = parseArgs(process.argv.slice(2));
  const dest = resolve(destArg ?? process.env.BENCH_HIDDEN_DIR ?? join(homedir(), ".foreman-bench", "hidden"));
  const suite = resolve(SUITE_DIR);

  if (dest === suite) throw new Error(`refusing to replace the suite itself (${dest})`);
  if (dest === resolve("/") || dest === resolve(homedir())) throw new Error(`refusing to use ${dest} as the install destination`);

  await rm(dest, { recursive: true, force: true });
  await mkdir(dest, { recursive: true });

  const copied = await copySuite(dest);
  const how = await installDependencies(dest);
  console.log(`installed the hidden suite in ${dest} (${copied} entries, dependencies ${how})`);
}

main().catch((error) => {
  process.stderr.write(`install.mjs: ${error && error.message ? error.message : error}\n`);
  process.exitCode = 1;
});

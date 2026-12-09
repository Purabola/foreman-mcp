#!/usr/bin/env node
// Installs the hidden Ballast suite where grading runs it.
//
//   node bench/tasks/ballast/hidden/install.mjs [--dest <dir>]
//
// Default destination: $BENCH_HIDDEN_BALLAST_DIR, else
// ~/.foreman-bench/hidden-ballast. Copies lib/, tests/, run.mjs, install.mjs,
// package.json, .gitignore and README.md. Leaves behind the suite's own
// self-tests (test/), node_modules and any result JSON. Idempotent: an
// existing copy at the destination is replaced.
import fs, { realpathSync } from "node:fs";
import os from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SUITE_DIR = dirname(fileURLToPath(import.meta.url));

// The suite has no dependencies at all, so there is no install step: node:test
// and node built-ins are all it uses.
const EXCLUDED_NAMES = new Set(["node_modules", "test", ".DS_Store"]);
const EXCLUDED_FILES = [/^hidden.*\.json$/, /\.report\.json$/, /^report\.json$/];

const USAGE = "usage: node install.mjs [--dest <dir>]";

function parseArgs(argv) {
  let dest = null;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--dest") {
      dest = argv[++index];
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

function isResultFile(name) {
  return EXCLUDED_FILES.some((pattern) => pattern.test(name));
}

function copyEntry(source, target, name) {
  const stat = fs.statSync(source);
  if (stat.isDirectory()) {
    fs.mkdirSync(target, { recursive: true });
    let copied = 1;
    for (const child of fs.readdirSync(source)) {
      if (EXCLUDED_NAMES.has(child) || isResultFile(child)) continue;
      copied += copyEntry(join(source, child), join(target, child), child);
    }
    return copied;
  }
  fs.copyFileSync(source, target);
  fs.chmodSync(target, stat.mode);
  return 1;
}

/** Copy the suite into dest. Returns the number of entries copied. */
export function installSuite(destDir, sourceDir = SUITE_DIR) {
  const dest = resolve(destDir);
  const source = resolve(sourceDir);

  if (dest === source) throw new Error(`refusing to replace the suite itself (${dest})`);
  if (dest === resolve("/") || dest === resolve(os.homedir())) {
    throw new Error(`refusing to use ${dest} as the install destination`);
  }
  if (join(source, "/").startsWith(join(dest, "/"))) {
    throw new Error(`refusing to install into a parent of the suite (${dest})`);
  }

  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(dest, { recursive: true });

  let copied = 0;
  for (const name of fs.readdirSync(source).sort()) {
    if (EXCLUDED_NAMES.has(name) || isResultFile(name)) continue;
    copied += copyEntry(join(source, name), join(dest, name), name);
  }
  return copied;
}

function defaultDestination() {
  const fromEnv = process.env.BENCH_HIDDEN_BALLAST_DIR;
  if (fromEnv) return fromEnv;
  return join(os.homedir(), ".foreman-bench", "hidden-ballast");
}

function main() {
  const destArg = parseArgs(process.argv.slice(2));
  const dest = resolve(destArg ?? defaultDestination());
  const copied = installSuite(dest);
  console.log(`installed the hidden Ballast suite in ${dest} (${copied} entries, no dependencies)`);
}

function invokedDirectly() {
  if (process.argv[1] === undefined) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`install.mjs: ${error && error.message ? error.message : error}\n`);
    process.exitCode = 1;
  }
}

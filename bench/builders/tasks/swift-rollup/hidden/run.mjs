#!/usr/bin/env node
// Hidden checks for the swift-rollup task.
//   node hidden/run.mjs --ws <project dir> --out <result.json> [--shots <dir>]
// Builds the workspace with `swift build -c debug`, then runs ~28 black-box checks on
// .build/debug/rollup. Never edits files under --ws except build output.
import { spawn } from 'node:child_process';
import { writeFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const FX = join(HERE, 'fixtures');
const BUILD_LIMIT_MS = 120_000;
const RUN_LIMIT_MS = 6_000;
const GLOBAL_LIMIT_MS = 170_000;

const fx = (name) => join(FX, name);
const J = (by, tz, samples, skipped, buckets) => ({ by, tz, samples, skipped, buckets });
const bk = (start, total_wh, ...apps) => ({ start, total_wh, apps: apps.map(([app, wh]) => ({ app, wh })) });
const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);

// A step runs the binary once. Fields: file | stdinFile | args (extra flags before the file),
// code (expected exit code), json (expected parsed stdout), stdoutEmpty, skipLines (expected N list
// of `skipped line N:` stderr lines), text (fn(stdout, stderr) that throws on mismatch).
export const CHECKS = [
  // ---- integrate
  { id: 'integrate-trapezoid', group: 'integrate', title: 'trapezoid rule: ramp then flat, one app, default tz and grouping',
    steps: [{ file: 'integrate-trapezoid.jsonl', flags: ['--json'], code: 0,
      json: J('day', 'UTC', 4, 0, [bk('2026-03-10', 0.1, ['Safari', 0.1])]) }] },
  { id: 'integrate-multi-app', group: 'integrate', title: 'interleaved apps pair per app; sorted by Wh then name; total from unrounded values',
    steps: [{ file: 'integrate-multi-app.jsonl', flags: ['--json'], code: 0,
      json: J('day', 'UTC', 9, 0, [bk('2026-03-10', 0.15, ['Mail', 0.111], ['Safari', 0.019], ['Xcode', 0.019])]) }] },
  { id: 'integrate-unsorted', group: 'integrate', title: 'out-of-order and duplicate timestamps are sorted per app first',
    steps: [{ file: 'integrate-unsorted.jsonl', flags: ['--json'], code: 0,
      json: J('day', 'UTC', 5, 0, [bk('2026-03-10', 0.08, ['Safari', 0.08])]) }] },
  { id: 'integrate-time-formats', group: 'integrate', title: 'Z, +05:30, -05:00 with fraction, and epoch ms all map to the same instants',
    steps: [{ file: 'integrate-time-formats.jsonl', flags: ['--json'], code: 0,
      json: J('day', 'UTC', 4, 0, [bk('2026-03-10', 0.125, ['Safari', 0.125])]) }] },
  { id: 'integrate-split-interpolation', group: 'integrate', title: 'a pair across an hour boundary is split with linear interpolation of watts',
    steps: [{ file: 'integrate-split.jsonl', flags: ['--by', 'hour', '--json'], code: 0,
      json: J('hour', 'UTC', 3, 0, [bk('2026-03-10T11:00:00+00:00', 0.027, ['Safari', 0.027]),
                                    bk('2026-03-10T12:00:00+00:00', 0.112, ['Safari', 0.112])]) }] },

  // ---- gaps
  { id: 'gap-boundary-10s', group: 'gaps', title: 'a 10 s gap counts; 11 s and 17 s gaps count as 0',
    steps: [{ file: 'gap-boundary.jsonl', flags: ['--json'], code: 0,
      json: J('day', 'UTC', 6, 0, [bk('2026-03-10', 0.22, ['Safari', 0.22])]) }] },
  { id: 'gap-per-app', group: 'gaps', title: 'gaps are per app; an app with only gapped pairs is left out',
    steps: [{ file: 'gap-per-app.jsonl', flags: ['--json'], code: 0,
      json: J('day', 'UTC', 16, 0, [bk('2026-03-10', 0.22, ['Xcode', 0.2], ['Safari', 0.02])]) }] },

  // ---- dst and zones
  { id: 'dst-spring-hours', group: 'dst', title: 'New York 2026-03-08 by hour: no 02:00 hour, keys carry the offset',
    steps: [{ file: 'dst-spring-hour.jsonl', flags: ['--tz', 'America/New_York', '--by', 'hour', '--json'], code: 0,
      json: J('hour', 'America/New_York', 2162, 0, [
        bk('2026-03-08T00:00:00-05:00', 26.94, ['Safari', 17.96], ['Xcode', 8.98]),
        bk('2026-03-08T01:00:00-05:00', 54, ['Safari', 36], ['Xcode', 18]),
        bk('2026-03-08T03:00:00-04:00', 54, ['Safari', 36], ['Xcode', 18]),
        bk('2026-03-08T04:00:00-04:00', 27.06, ['Safari', 18.04], ['Xcode', 9.02])]) }] },
  { id: 'dst-spring-day', group: 'dst', title: 'New York spring-forward day is 23 hours: midnights at 05:00Z then 04:00Z',
    steps: [{ file: 'dst-spring-day.jsonl', flags: ['--tz', 'America/New_York', '--by', 'day', '--json'], code: 0,
      json: J('day', 'America/New_York', 28, 0, [
        bk('2026-03-07', 0.63, ['Safari', 0.63]), bk('2026-03-08', 1.3, ['Safari', 1.3]), bk('2026-03-09', 0.67, ['Safari', 0.67])]) }] },
  { id: 'dst-fall-hours', group: 'dst', title: 'New York 2026-11-01 by hour: the 01:00 hour happens twice, as two buckets',
    steps: [{ file: 'dst-fall-hour.jsonl', flags: ['--tz', 'America/New_York', '--by', 'hour', '--json'], code: 0,
      json: J('hour', 'America/New_York', 1081, 0, [
        bk('2026-11-01T00:00:00-04:00', 17.96, ['Safari', 17.96]),
        bk('2026-11-01T01:00:00-04:00', 36, ['Safari', 36]),
        bk('2026-11-01T01:00:00-05:00', 36, ['Safari', 36]),
        bk('2026-11-01T02:00:00-05:00', 18.04, ['Safari', 18.04])]) }] },
  { id: 'dst-fall-day', group: 'dst', title: 'New York fall-back day is 25 hours: midnights at 04:00Z then 05:00Z',
    steps: [{ file: 'dst-fall-day.jsonl', flags: ['--tz', 'America/New_York', '--by', 'day', '--json'], code: 0,
      json: J('day', 'America/New_York', 28, 0, [
        bk('2026-10-31', 0.63, ['Safari', 0.63]), bk('2026-11-01', 1.3, ['Safari', 1.3]), bk('2026-11-02', 0.67, ['Safari', 0.67])]) }] },
  { id: 'dst-berlin-hours', group: 'dst', title: 'Berlin 2026-03-29 by hour: +01:00 to +02:00 jump at 01:00Z',
    steps: [{ file: 'dst-berlin-hour.jsonl', flags: ['--tz', 'Europe/Berlin', '--by', 'hour', '--json'], code: 0,
      json: J('hour', 'Europe/Berlin', 721, 0, [
        bk('2026-03-29T01:00:00+01:00', 17.96, ['Safari', 17.96]),
        bk('2026-03-29T03:00:00+02:00', 36, ['Safari', 36]),
        bk('2026-03-29T04:00:00+02:00', 18.04, ['Safari', 18.04])]) }] },
  { id: 'tz-half-hour-offset', group: 'dst', title: 'Kolkata (+05:30): local hours start at :30 UTC',
    steps: [{ file: 'zone-kolkata-hour.jsonl', flags: ['--tz', 'Asia/Kolkata', '--by', 'hour', '--json'], code: 0,
      json: J('hour', 'Asia/Kolkata', 481, 0, [
        bk('2026-01-15T15:00:00+05:30', 17.96, ['Safari', 17.96]),
        bk('2026-01-15T16:00:00+05:30', 30.04, ['Safari', 30.04])]) }] },

  // ---- filters
  { id: 'filter-plugged', group: 'filters', title: '--plugged keeps an interval only if both samples are plugged in',
    steps: [{ file: 'filter-mixed.jsonl', flags: ['--plugged', '--json'], code: 0,
      json: J('day', 'UTC', 12, 0, [bk('2026-03-10', 0.09, ['Xcode', 0.05], ['Safari', 0.04])]) }] },
  { id: 'filter-battery', group: 'filters', title: '--battery keeps an interval only if both samples are on battery',
    steps: [{ file: 'filter-mixed.jsonl', flags: ['--battery', '--json'], code: 0,
      json: J('day', 'UTC', 12, 0, [bk('2026-03-10', 0.02, ['Safari', 0.02])]) }] },
  { id: 'filter-top-per-bucket', group: 'filters', title: '--top N cuts apps per bucket, ties by name; total_wh still counts every app',
    steps: [{ file: 'filter-top.jsonl', flags: ['--by', 'hour', '--top', '2', '--json'], code: 0,
      json: J('hour', 'UTC', 12, 0, [
        bk('2026-03-10T12:00:00+00:00', 1, ['Charlie', 0.5], ['Alpha', 0.2]),
        bk('2026-03-10T13:00:00+00:00', 0.4, ['Echo', 0.3], ['Alpha', 0.1])]) }] },
  { id: 'filter-empty-result', group: 'filters', title: 'valid samples but no energy: exit 0 with an empty buckets array',
    steps: [
      { file: 'single-sample.jsonl', flags: ['--json'], code: 0, json: J('day', 'UTC', 1, 0, []) },
      { file: 'battery-only.jsonl', flags: ['--plugged', '--json'], code: 0, json: J('day', 'UTC', 3, 0, []) }] },

  // ---- errors
  { id: 'errors-bad-lines', group: 'errors', title: 'bad lines are skipped, counted, and named on stderr; blank lines are ignored',
    steps: [{ file: 'err-bad-lines.jsonl', flags: ['--json'], code: 0,
      json: J('day', 'UTC', 4, 11, [bk('2026-03-10', 0.06, ['Safari', 0.06])]),
      skipLines: [2, 4, 5, 6, 7, 8, 10, 11, 12, 14, 15] }] },
  { id: 'errors-edge-lines', group: 'errors', title: 'CRLF, epoch ms, 1e999, NaN, plugged as number, unicode app name',
    steps: [{ file: 'err-edge-lines.jsonl', flags: ['--json'], code: 0,
      json: J('day', 'UTC', 6, 5, [bk('2026-03-10', 0.078, ['Safari', 0.05], ['Café ☕', 0.028])]),
      skipLines: [2, 3, 4, 5, 7] }] },
  { id: 'errors-no-valid-samples', group: 'errors', title: 'no valid samples: exit 3, empty stdout (garbage file and empty file)',
    steps: [
      { file: 'err-no-valid.jsonl', flags: ['--json'], code: 3, stdoutEmpty: true, skipLines: [1, 2, 4] },
      { file: 'empty.jsonl', flags: [], code: 3, stdoutEmpty: true, skipLines: [] }] },
  { id: 'errors-unreadable-file', group: 'errors', title: 'missing file and a directory: exit 4, empty stdout',
    steps: [
      { file: 'does-not-exist.jsonl', flags: ['--json'], code: 4, stdoutEmpty: true },
      { path: FX, flags: [], code: 4, stdoutEmpty: true }] },

  // ---- cli
  { id: 'cli-stdin-dash', group: 'cli', title: 'file argument `-` reads stdin',
    steps: [{ stdinFile: 'integrate-multi-app.jsonl', flags: ['--json'], path: '-', code: 0,
      json: J('day', 'UTC', 9, 0, [bk('2026-03-10', 0.15, ['Mail', 0.111], ['Safari', 0.019], ['Xcode', 0.019])]) }] },
  { id: 'cli-table-output', group: 'cli', title: 'human table: header line, indented app lines, samples/skipped footer',
    steps: [
      { file: 'integrate-multi-app.jsonl', flags: [], code: 0, text: (o) => {
        const lines = o.trimEnd().split('\n');
        const want = [/^2026-03-10 {2}total 0\.150 Wh$/, /^ {2}Mail\s+0\.111 Wh$/, /^ {2}Safari\s+0\.019 Wh$/, /^ {2}Xcode\s+0\.019 Wh$/, /^samples: 9, skipped: 0$/];
        if (lines.length !== want.length) throw new Error(`expected ${want.length} lines, got ${lines.length}: ${JSON.stringify(o)}`);
        want.forEach((re, i) => { if (!re.test(lines[i])) throw new Error(`line ${i + 1} ${JSON.stringify(lines[i])} does not match ${re}`); });
      } },
      { file: 'integrate-split.jsonl', flags: ['--by', 'hour'], code: 0, text: (o) => {
        const lines = o.trimEnd().split('\n');
        if (!/^2026-03-10T11:00:00\+00:00 {2}total 0\.027 Wh$/.test(lines[0])) throw new Error(`bad hour header ${JSON.stringify(lines[0])}`);
        if (!/^2026-03-10T12:00:00\+00:00 {2}total 0\.112 Wh$/.test(lines[2])) throw new Error(`bad second header ${JSON.stringify(lines[2])}`);
      } }] },
  { id: 'cli-help', group: 'cli', title: '--help prints usage on stdout and exits 0',
    steps: [{ flags: ['--help'], noFile: true, code: 0, text: (o) => {
      if (!/usage/i.test(o)) throw new Error('stdout has no "usage"');
      for (const f of ['--tz', '--by', '--top', '--plugged', '--battery', '--json']) if (!o.includes(f)) throw new Error(`usage does not mention ${f}`);
    } }] },
  { id: 'cli-defaults-and-tz-day', group: 'cli', title: 'default is UTC and day; --tz Asia/Tokyo moves the midnight',
    steps: [
      { file: 'utc-midnight.jsonl', flags: ['--json'], code: 0,
        json: J('day', 'UTC', 2, 0, [bk('2026-03-10', 0.04, ['Safari', 0.04]), bk('2026-03-11', 0.04, ['Safari', 0.04])]) },
      { file: 'utc-midnight.jsonl', flags: ['--tz', 'UTC', '--by', 'day', '--json'], code: 0,
        json: J('day', 'UTC', 2, 0, [bk('2026-03-10', 0.04, ['Safari', 0.04]), bk('2026-03-11', 0.04, ['Safari', 0.04])]) },
      { file: 'utc-midnight.jsonl', flags: ['--tz', 'Asia/Tokyo', '--json'], code: 0,
        json: J('day', 'Asia/Tokyo', 2, 0, [bk('2026-03-11', 0.08, ['Safari', 0.08])]) }] },
  { id: 'cli-unknown-flag', group: 'cli', title: 'unknown flag, or a flag missing its value: exit 2, empty stdout',
    steps: [
      { file: 'integrate-trapezoid.jsonl', flags: ['--bogus'], code: 2, stdoutEmpty: true },
      { file: 'integrate-trapezoid.jsonl', flags: ['-x'], code: 2, stdoutEmpty: true },
      { flags: ['--tz'], noFile: true, code: 2, stdoutEmpty: true, fileFirst: 'integrate-trapezoid.jsonl' }] },
  { id: 'cli-bad-tz', group: 'cli', title: 'unknown time zone: exit 2, and usage errors come before reading the file',
    steps: [
      { file: 'integrate-trapezoid.jsonl', flags: ['--tz', 'Mars/Base'], code: 2, stdoutEmpty: true },
      { file: 'does-not-exist.jsonl', flags: ['--tz', 'Mars/Base'], code: 2, stdoutEmpty: true },
      { file: 'does-not-exist.jsonl', flags: ['--bogus'], code: 2, stdoutEmpty: true }] },
  { id: 'cli-bad-values', group: 'cli', title: 'bad --by, --top 0/-1/x, --plugged with --battery, no file, two files: exit 2',
    steps: [
      { file: 'integrate-trapezoid.jsonl', flags: ['--by', 'week'], code: 2, stdoutEmpty: true },
      { file: 'integrate-trapezoid.jsonl', flags: ['--top', '0'], code: 2, stdoutEmpty: true },
      { file: 'integrate-trapezoid.jsonl', flags: ['--top', '-1'], code: 2, stdoutEmpty: true },
      { file: 'integrate-trapezoid.jsonl', flags: ['--top', 'x'], code: 2, stdoutEmpty: true },
      { file: 'integrate-trapezoid.jsonl', flags: ['--plugged', '--battery'], code: 2, stdoutEmpty: true },
      { flags: ['--json'], noFile: true, code: 2, stdoutEmpty: true },
      { file: 'integrate-trapezoid.jsonl', flags: ['--json', fx('integrate-unsorted.jsonl')], code: 2, stdoutEmpty: true }] },
];

// ---------- runner ----------

function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) if (argv[i].startsWith('--')) o[argv[i].slice(2)] = argv[++i];
  return o;
}

function exec(cmd, args, { cwd, input, timeoutMs, maxBytes = 4_000_000 }) {
  return new Promise((resolveP) => {
    let out = '', err = '', done = false, timedOut = false;
    let child;
    try {
      child = spawn(cmd, args, { cwd, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) {
      return resolveP({ code: null, stdout: '', stderr: String(e), timedOut: false, spawnError: true });
    }
    const finish = (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolveP({ code, stdout: out, stderr: err, timedOut });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* gone */ } }
      setTimeout(() => finish(null), 300);
    }, timeoutMs);
    child.stdout.on('data', (d) => { if (out.length < maxBytes) out += d; });
    child.stderr.on('data', (d) => { if (err.length < maxBytes) err += d; });
    child.on('error', (e) => { err += String(e); finish(null); });
    child.on('close', (code) => finish(code));
    child.stdin.on('error', () => {});
    child.stdin.end(input ?? '');
  });
}

const near = (a, b) => typeof a === 'number' && typeof b === 'number' && Math.abs(a - b) <= 5e-7;
function diff(actual, expected, path = '$') {
  if (typeof expected === 'number') return near(actual, expected) ? null : `${path}: expected ${expected}, got ${JSON.stringify(actual)}`;
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) return `${path}: expected an array, got ${JSON.stringify(actual)}`;
    if (actual.length !== expected.length) return `${path}: expected ${expected.length} items, got ${actual.length}: ${JSON.stringify(actual).slice(0, 400)}`;
    for (let i = 0; i < expected.length; i++) { const d = diff(actual[i], expected[i], `${path}[${i}]`); if (d) return d; }
    return null;
  }
  if (expected && typeof expected === 'object') {
    if (!actual || typeof actual !== 'object' || Array.isArray(actual)) return `${path}: expected an object, got ${JSON.stringify(actual)}`;
    const ek = Object.keys(expected).sort(), ak = Object.keys(actual).sort();
    if (ek.join() !== ak.join()) return `${path}: keys ${JSON.stringify(ak)} differ from ${JSON.stringify(ek)}`;
    for (const k of ek) { const d = diff(actual[k], expected[k], `${path}.${k}`); if (d) return d; }
    return null;
  }
  return actual === expected ? null : `${path}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`;
}

export function stepArgs(step) {
  const args = [...step.flags];
  if (step.noFile) return args;
  if (step.path !== undefined) args.push(step.path);
  else if (step.file) args.push(fx(step.file));
  return args;
}

async function runStep(bin, ws, step, state) {
  const args = stepArgs(step);
  if (step.fileFirst) args.unshift(fx(step.fileFirst));
  let input;
  if (step.stdinFile) input = readFileSync(fx(step.stdinFile), 'utf8');
  const r = await exec(bin, args, { cwd: ws, input, timeoutMs: RUN_LIMIT_MS });
  if (r.timedOut) { state.hung++; throw new Error(`timed out after ${RUN_LIMIT_MS} ms (args: ${args.join(' ').replaceAll(FX, '<fx>')})`); }
  const label = args.join(' ').replaceAll(FX, '<fx>');
  if (r.code !== step.code) throw new Error(`exit code ${r.code}, expected ${step.code} (args: ${label}); stderr: ${r.stderr.slice(0, 300)}`);
  if (step.stdoutEmpty && r.stdout.trim() !== '') throw new Error(`stdout should be empty, got ${JSON.stringify(r.stdout.slice(0, 200))}`);
  if (step.json) {
    let parsed;
    try { parsed = JSON.parse(r.stdout); } catch (e) { throw new Error(`stdout is not JSON (${label}): ${JSON.stringify(r.stdout.slice(0, 200))}`); }
    const d = diff(parsed, step.json);
    if (d) throw new Error(`${d} (args: ${label})`);
  }
  if (step.skipLines) {
    const got = r.stderr.split('\n').filter((l) => l.startsWith('skipped line')).map((l) => {
      const m = /^skipped line (\d+): \S/.exec(l);
      if (!m) throw new Error(`stderr line does not match "skipped line N: <reason>": ${JSON.stringify(l)}`);
      return Number(m[1]);
    });
    if (got.join() !== step.skipLines.join()) throw new Error(`skipped line numbers [${got}] expected [${step.skipLines}]`);
  }
  if (step.text) step.text(r.stdout, r.stderr);
}

async function main() {
  const a = parseArgs(process.argv.slice(2));
  if (!a.ws || !a.out) { console.error('usage: node hidden/run.mjs --ws <dir> --out <file.json> [--shots <dir>]'); process.exit(2); }
  const ws = resolve(a.ws);
  const t0 = Date.now();
  const result = { total: CHECKS.length, passed: 0, failed: 0, passRate: 0, durationMs: 0, buildOk: false, tests: [], shots: [] };
  const write = () => {
    result.passed = result.tests.filter((t) => t.status === 'passed').length;
    result.failed = result.tests.length - result.passed;
    result.passRate = result.total ? result.passed / result.total : 0;
    result.durationMs = Date.now() - t0;
    mkdirSync(dirname(resolve(a.out)), { recursive: true });
    writeFileSync(a.out, JSON.stringify(result, null, 2));
  };
  const failAll = (why) => {
    for (const c of CHECKS.slice(result.tests.length)) result.tests.push({ id: c.id, title: c.title, group: c.group, status: 'failed', error: why });
  };
  let buildErr = null;
  try {
    const b = await exec('swift', ['build', '-c', 'debug'], { cwd: ws, timeoutMs: BUILD_LIMIT_MS, maxBytes: 200_000 });
    const outLines = (b.stdout + b.stderr).split('\n').filter((l) => !/search path/.test(l));
    const errLines = outLines.filter((l) => /error:/.test(l)).map((l) => l.slice(0, 240));
    const tail = (errLines.length ? errLines.slice(0, 6) : outLines.slice(-8)).join('\n');
    if (b.timedOut) buildErr = `swift build timed out after ${BUILD_LIMIT_MS / 1000} s`;
    else if (b.code !== 0) buildErr = `swift build failed (exit ${b.code}): ${tail.slice(0, 1200)}`;
  } catch (e) { buildErr = `swift build could not start: ${e}`; }
  const bin = join(ws, '.build', 'debug', 'rollup');
  if (!buildErr && !existsSync(bin)) buildErr = `build ok but ${bin} does not exist`;
  if (buildErr) {
    failAll(buildErr);
    write();
    return;
  }
  result.buildOk = true;
  const state = { hung: 0 };
  for (const c of CHECKS) {
    let error = null;
    if (Date.now() - t0 > GLOBAL_LIMIT_MS) error = 'global time limit reached before this check ran';
    else if (state.hung >= 3) error = 'binary hung on earlier checks; remaining checks skipped';
    else {
      try { for (const step of c.steps) await runStep(bin, ws, step, state); } catch (e) { error = String(e.message ?? e); }
    }
    result.tests.push({ id: c.id, title: c.title, group: c.group, status: error ? 'failed' : 'passed', error });
  }
  write();
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
}

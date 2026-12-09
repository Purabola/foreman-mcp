// The blind judge: prompt building, scrubbing, verdict parsing, the
// both-orders agree/tie rule, and the CLI with a stub claude.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { tmpDir, fakeRun, runNode, harnessEnv, readJson, TEST_DIR } from "./helpers.mjs";
import { buildPrompt, parseVerdict, combine, scrub, identifyingTerms, judgePair, copySide } from "../lib/judge.mjs";

const STUB = path.join(TEST_DIR, "fixtures", "stub-claude.mjs");

test("the prompt holds the spec, the rubric and both sides' files, and no model or run names", () => {
  const p = buildPrompt({ kind: "code", spec: "# Spec\nDo the thing.", files: { A: ["/tmp/j/A/diff.patch"], B: ["/tmp/j/B/diff.patch"] } });
  assert.match(p, /Side A files:\n- \/tmp\/j\/A\/diff\.patch/);
  assert.match(p, /Side B files:\n- \/tmp\/j\/B\/diff\.patch/);
  assert.match(p, /Do the thing\./);
  for (const d of ["correctness", "edgeCases", "quality", "completeness", "preferred"]) assert.match(p, new RegExp(d));
  assert.match(p, /code quality/);
  assert.doesNotMatch(p, /deepseek|ember|muse|-r\d/i);
  const v = buildPrompt({ kind: "visual", spec: "s", files: { A: ["/t/A/main.png"], B: [] } });
  assert.match(v, /visual quality/);
  assert.match(v, /screenshots/);
  assert.match(v, /Side B files:\n- \(none/);
});

test("scrub removes model names and run ids from diffs, whole words only", () => {
  const r = { runId: "20261209-100000-tiny-ember-r1", taskId: "tabc123", runDir: "/x/runs/20261209-100000-tiny-ember-r1" };
  const text = "// made by Ember on meta/muse-ember-1.1 in /x/runs/20261209-100000-tiny-ember-r1/project task tabc123\nremember December members; DeepSeek";
  const out = scrub(text, identifyingTerms(r));
  assert.doesNotMatch(out, /\bember\b|muse|tabc123|20261209|deepseek/i);
  assert.match(out, /remember December members/);
});

test("copySide copies a code run's diff under a neutral name", () => {
  const root = tmpDir();
  const runDir = fakeRun(root, { runId: "20261209-100000-tiny-ember-r1", task: "tiny", model: "ember", rep: 1 }, { "diff.patch": "+// ember was here\n+x\n" });
  const dest = path.join(tmpDir(), "A");
  const files = copySide("code", { runId: "20261209-100000-tiny-ember-r1", runDir }, dest);
  assert.deepEqual(files, [path.join(dest, "diff.patch")]);
  assert.equal(fs.readFileSync(files[0], "utf8"), "+// [redacted] was here\n+x\n");
});

test("parseVerdict reads the envelope, fenced JSON and the preferred side", () => {
  const reply = { A: { correctness: 8, edgeCases: 7, quality: 6, completeness: 9, notes: "a" }, B: { correctness: 3, edgeCases: 3, quality: 3, completeness: 3, notes: "b" }, preferred: "a", reason: "r" };
  const v = parseVerdict(JSON.stringify({ result: "Here:\n```json\n" + JSON.stringify(reply) + "\n```" }));
  assert.equal(v.preferred, "A");
  assert.equal(v.A.completeness, 9);
  assert.equal(parseVerdict(JSON.stringify({ ...reply, preferred: "neither" })).preferred, "tie");
  assert.throws(() => parseVerdict(JSON.stringify({ ...reply, B: { ...reply.B, quality: 11 } })), /B\.quality/);
});

test("combine: a winner only when both orders prefer the same model", () => {
  assert.deepEqual(combine([{ preferredModel: "ember" }, { preferredModel: "ember" }]), { winner: "ember", agreed: true, picks: ["ember", "ember"] });
  assert.equal(combine([{ preferredModel: "ember" }, { preferredModel: "deepseek" }]).winner, "tie");
  assert.equal(combine([{ preferredModel: "tie" }, { preferredModel: "tie" }]).winner, "tie");
  assert.equal(combine([{ preferredModel: "deepseek" }, { preferredModel: "tie" }]).winner, "tie");
});

function pairRoot() {
  const root = tmpDir();
  const runs = {};
  for (const [model, body] of [["deepseek", "+plain\n"], ["ember", "+GOOD\n"]]) {
    const r = { runId: `20261209-10000${model.length}-tiny-${model}-r1`, task: "tiny", model, rep: 1 };
    runs[model] = { ...r, runDir: fakeRun(root, r, { "diff.patch": body }) };
  }
  return { root, pair: { task: "tiny", rep: 1, runs } };
}

test("judgePair runs both orders with A and B swapped", async () => {
  const { pair } = pairRoot();
  const seen = [];
  const judgeFn = async ({ prompt, allowedTools }) => {
    assert.deepEqual(allowedTools, ["Read"]);
    const a = prompt.split("Side A files:\n- ")[1].split("\n")[0];
    seen.push(fs.readFileSync(a, "utf8"));
    const pref = fs.readFileSync(a, "utf8").includes("GOOD") ? "A" : "B";
    const row = { correctness: 5, edgeCases: 5, quality: 5, completeness: 5 };
    return { stub: true, text: JSON.stringify({ A: row, B: row, preferred: pref }) };
  };
  const rec = await judgePair({ pair, kind: "code", spec: "s", judgeFn, firstA: "deepseek" });
  assert.deepEqual(rec.orders.map((o) => o.labels), [{ A: "deepseek", B: "ember" }, { A: "ember", B: "deepseek" }]);
  assert.deepEqual(seen, ["+plain\n", "+GOOD\n"]);
  assert.equal(rec.winner, "ember");
  assert.equal(rec.agreed, true);
  assert.deepEqual(rec.runs, { deepseek: pair.runs.deepseek.runId, ember: pair.runs.ember.runId });
});

test("CLI with a stub claude: agreement gives a winner, position bias gives a tie", async () => {
  const { root } = pairRoot();
  const prompts = path.join(tmpDir(), "prompts.jsonl");
  const env = (mode) => harnessEnv(tmpDir(), { BENCH_JUDGE_CMD: `${process.execPath} ${STUB}`, STUB_JUDGE: mode, STUB_PROMPTS: prompts });
  let res = await runNode("judge.mjs", ["--root", root], { env: env("quality") });
  assert.equal(res.code, 0, res.stdout + res.stderr);
  let rec = readJson(path.join(root, "judge", "tiny-r1.json"));
  assert.equal(rec.winner, "ember");
  assert.equal(rec.judgeModel, "stub");
  assert.equal(rec.orders.length, 2);
  assert.notEqual(rec.orders[0].labels.A, rec.orders[1].labels.A);
  assert.equal(rec.scores.ember.correctness, 9);
  for (const line of fs.readFileSync(prompts, "utf8").trim().split("\n")) {
    const p = JSON.parse(line);
    assert.doesNotMatch(p, /deepseek|ember|muse|20261209/i, "blind prompt");
    assert.match(p, /Implement `add\(a, b\)`/, "the task spec is in the prompt");
  }

  res = await runNode("judge.mjs", ["--root", root], { env: env("A") });
  assert.match(res.stdout, /keep .*tiny-r1\.json/, "an existing verdict is kept");
  res = await runNode("judge.mjs", ["--root", root, "--force"], { env: env("A") });
  assert.equal(res.code, 0, res.stderr);
  rec = readJson(path.join(root, "judge", "tiny-r1.json"));
  assert.equal(rec.winner, "tie");
  assert.equal(rec.agreed, false);

  res = await runNode("judge.mjs", ["--root", root, "--force", "--dry-run"], { env: env("A") });
  assert.match(res.stdout, /would judge tiny r1 \(code\)/);
  assert.match(res.stdout, /Side A files:\n- <tmp>\/A\/diff\.patch/);
});

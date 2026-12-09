#!/usr/bin/env node
// Hidden checks for the "harbor-dusk" builder bench task.
// node hidden/run.mjs --ws <project dir> --out <result.json> [--shots <dir>]
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const T0 = Date.now();
const TOTAL_BUDGET_MS = 120_000; // checks stop here; the watchdog fires 12 s later (3 minute rule)
const BUILD_TIMEOUT_MS = 70_000;

// ---------- args ----------
const args = process.argv.slice(2);
const arg = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const WS = path.resolve(arg("--ws") ?? ".");
const OUT = path.resolve(arg("--out") ?? "result.json");
const SHOTS = arg("--shots") ? path.resolve(arg("--shots")) : null;

// ---------- result bookkeeping ----------
const tests = [];
const shots = [];
let buildOk = false;
let written = false;

function writeResult() {
  if (written) return;
  written = true;
  const passed = tests.filter((t) => t.status === "passed").length;
  const total = tests.length;
  const result = {
    total,
    passed,
    failed: total - passed,
    passRate: total ? Math.round((passed / total) * 1000) / 1000 : 0,
    durationMs: Date.now() - T0,
    buildOk,
    tests,
    shots,
  };
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(result, null, 2));
}

// ---------- the check list ----------
const CHECKS = []; // {id, title, group, run, ms}
const check = (id, group, title, run, ms = 12_000) => CHECKS.push({ id, group, title, run, ms });

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}
const near = (a, b, tol) => Math.abs(a - b) <= tol;
const TAU = Math.PI * 2;
const angDiff = (a, b) => {
  let d = (a - b) % TAU;
  if (d > Math.PI) d -= TAU;
  if (d < -Math.PI) d += TAU;
  return d;
};
const fin = (v) => typeof v === "number" && Number.isFinite(v);

// Page-side helpers, installed before any page script runs.
const INIT = () => {
  window.__texts = [];
  for (const m of ["fillText", "strokeText"]) {
    const orig = CanvasRenderingContext2D.prototype[m];
    CanvasRenderingContext2D.prototype[m] = function (t, ...rest) {
      try {
        window.__texts.push(String(t));
      } catch {}
      return orig.call(this, t, ...rest);
    };
  }
  window.__cb = [];
  window.__cbOn = false;
  const raf0 = window.requestAnimationFrame.bind(window);
  window.__raf0 = raf0;
  window.requestAnimationFrame = (cb) =>
    raf0((ts) => {
      const t = performance.now();
      try {
        cb(ts);
      } finally {
        if (window.__cbOn) {
          // read one pixel back so the cost of rasterizing the frame is counted too
          try {
            document.getElementById("scene").getContext("2d").getImageData(0, 0, 1, 1);
          } catch {}
          window.__cb.push(performance.now() - t);
        }
      }
    });
  const lumOf = (r, g, b) => 0.299 * r + 0.587 * g + 0.114 * b;
  window.__h = {
    S: () => window.__scene,
    clip(x0, y0, x1, y1) {
      return [
        Math.max(0, Math.floor(x0)),
        Math.max(0, Math.floor(y0)),
        Math.min(960, Math.ceil(x1)),
        Math.min(540, Math.ceil(y1)),
      ];
    },
    stats(x0, y0, x1, y1) {
      [x0, y0, x1, y1] = this.clip(x0, y0, x1, y1);
      const c = document.getElementById("scene");
      const d = c.getContext("2d").getImageData(x0, y0, x1 - x0, y1 - y0).data;
      let n = 0, sum = 0, sq = 0, R = 0, G = 0, B = 0;
      for (let i = 0; i < d.length; i += 4) {
        const l = lumOf(d[i], d[i + 1], d[i + 2]);
        sum += l; sq += l * l; R += d[i]; G += d[i + 1]; B += d[i + 2]; n++;
      }
      const mean = sum / n;
      return { mean, std: Math.sqrt(Math.max(0, sq / n - mean * mean)), r: R / n, g: G / n, b: B / n, n };
    },
    countBright(x0, y0, x1, y1, thr) {
      [x0, y0, x1, y1] = this.clip(x0, y0, x1, y1);
      const c = document.getElementById("scene");
      const d = c.getContext("2d").getImageData(x0, y0, x1 - x0, y1 - y0).data;
      let k = 0;
      for (let i = 0; i < d.length; i += 4) if (lumOf(d[i], d[i + 1], d[i + 2]) > thr) k++;
      return k;
    },
    distinct() {
      const c = document.getElementById("scene");
      const d = c.getContext("2d").getImageData(0, 0, 960, 540).data;
      const set = new Set();
      for (let y = 0; y < 540; y += 3)
        for (let x = 0; x < 960; x += 3) {
          const i = (y * 960 + x) * 4;
          set.add(((d[i] >> 3) << 10) | ((d[i + 1] >> 3) << 5) | (d[i + 2] >> 3));
        }
      return set.size;
    },
    boatAz(s) {
      let az = Math.atan2((s.boat.y - 262) / 0.25, s.boat.x - 806);
      if (az < 0) az += 2 * Math.PI;
      return az;
    },
    boatBox(s) {
      return [s.boat.x - 40, s.boat.y - 75, s.boat.x + 40, s.boat.y + 8];
    },
    async frames(n) {
      for (let i = 0; i < n; i++) await new Promise((r) => requestAnimationFrame(r));
    },
    async texts() {
      window.__texts.length = 0;
      window.__scene.step(10);
      await this.frames(2);
      return window.__texts.slice();
    },
  };
};

// Every check starts from a clean, manual, seeded scene.
const fresh = (seed) =>
  `(() => { const s = window.__scene; s.manual(true); s.seed(${seed}); })()`;

// ---------- hook group ----------
check("hook-exists", "hook", "window.__scene exposes seed, manual, step, press, release, state", async ({ ev }) => {
  const r = await ev(() => {
    const s = window.__scene;
    if (!s) return "missing";
    const miss = ["seed", "manual", "step", "press", "release", "state"].filter((k) => typeof s[k] !== "function");
    return miss.length ? "missing: " + miss.join(",") : "ok";
  });
  assert(r === "ok", r);
});

check("hook-state-shape", "hook", "state() returns the documented shape and units", async ({ ev }) => {
  const s = await ev(`${fresh(1)}, window.__scene.state()`);
  assert(fin(s.t) && near(s.t, 0, 0.001), "t must be 0 after seed()");
  assert(s.paused === false, "paused must be false after seed()");
  for (const k of ["x", "y", "heading", "speed", "heel"]) assert(fin(s.boat?.[k]), `boat.${k} must be a number`);
  assert(fin(s.beamAngle), "beamAngle must be a number");
  assert(Array.isArray(s.gulls), "gulls must be an array");
  assert(Number.isInteger(s.stars), "stars must be an integer");
  assert(s.boat.heading >= 0 && s.boat.heading < TAU + 1e-9, "boat.heading must be in [0, 2pi)");
  assert(near(s.boat.speed, 0, 0.5), "boat.speed must start at 0");
  assert(s.boat.x > 70 && s.boat.x < 890 && s.boat.y >= 300 && s.boat.y <= 480, "boat must start inside the harbor bounds");
});

check("canvas-size", "hook", "canvas#scene is 960x540 and fills its box", async ({ ev }) => {
  const r = await ev(() => {
    const c = document.getElementById("scene");
    if (!c) return "no canvas#scene";
    const b = c.getBoundingClientRect();
    return { w: c.width, h: c.height, bw: Math.round(b.width), bh: Math.round(b.height), tag: c.tagName };
  });
  assert(typeof r === "object", String(r));
  assert(r.tag === "CANVAS" && r.w === 960 && r.h === 540, `canvas attributes ${r.w}x${r.h}`);
  assert(r.bw === 960 && r.bh === 540, `canvas is shown at ${r.bw}x${r.bh}`);
});

check("no-console-errors", "hook", "no console errors or page errors during the whole run", async ({ ctx, ev }) => {
  await ev(() => window.__scene.state()); // only counts when the scene actually runs
  assert(ctx.errors.length === 0, ctx.errors.slice(0, 3).join(" | "));
}, 6000);

check("no-external-network", "hook", "no requests outside the local server", async ({ ctx, ev }) => {
  await ev(() => window.__scene.state()); // only counts when the scene actually runs
  assert(ctx.external.length === 0, "external: " + ctx.external.slice(0, 3).join(", "));
}, 6000);

// ---------- motion group ----------
check("determinism", "motion", "same seed and same inputs give identical state; other seed changes gulls", async ({ ev }) => {
  const run = (seed) =>
    ev(`(() => { const s = window.__scene; s.manual(true); s.seed(${seed}); s.press("ArrowRight"); s.step(2000); s.release("ArrowRight"); s.step(3000); return JSON.stringify(s.state()); })()`);
  const a = await run(7);
  const b = await run(7);
  assert(a === b, "state differs between two identical runs");
  const c = await run(8);
  const ga = JSON.parse(a).gulls;
  const gc = JSON.parse(c).gulls;
  assert(ga.length > 0 && JSON.stringify(ga) !== JSON.stringify(gc), "gull positions do not depend on the seed");
});

check("step-advances-time", "motion", "step(ms) advances t by ms/1000, also when split in small steps", async ({ ev }) => {
  const r = await ev(() => {
    const s = window.__scene;
    s.manual(true); s.seed(5); s.step(1000);
    const a = s.state();
    s.seed(5);
    for (let i = 0; i < 100; i++) s.step(10);
    const b = s.state();
    return { ta: a.t, tb: b.t, ax: a.boat.x, bx: b.boat.x, ay: a.boat.y, by: b.boat.y };
  });
  assert(near(r.ta, 1, 0.012), `t after step(1000) is ${r.ta}`);
  assert(near(r.tb, 1, 0.03), `t after 100 x step(10) is ${r.tb}`);
  assert(near(r.ax, r.bx, 2) && near(r.ay, r.by, 2), "boat position depends on how the time is split");
});

check("beam-period", "motion", "beamAngle turns once per 8 s, in [0, 2pi), starting at 0", async ({ ev }) => {
  const r = await ev(() => {
    const s = window.__scene;
    s.manual(true); s.seed(3);
    const out = [s.state().beamAngle];
    for (let i = 0; i < 4; i++) { s.step(2000); out.push(s.state().beamAngle); }
    s.seed(3); s.step(7500);
    out.push(s.state().beamAngle);
    return out;
  });
  const [a0, a2, a4, a6, a8, a75] = r;
  assert(r.every((v) => fin(v) && v >= 0 && v < TAU + 1e-6), "beamAngle left [0, 2pi)");
  assert(near(a0, 0, 0.05), `beamAngle at t=0 is ${a0}`);
  assert(near(a2, Math.PI / 2, 0.08), `beamAngle at 2 s is ${a2}`);
  assert(near(a4, Math.PI, 0.08), `beamAngle at 4 s is ${a4}`);
  assert(near(a6, 1.5 * Math.PI, 0.08), `beamAngle at 6 s is ${a6}`);
  assert(Math.abs(angDiff(a8, 0)) < 0.08, `beamAngle at 8 s is ${a8}`);
  assert(near(a75, 1.875 * Math.PI, 0.08), `beamAngle at 7.5 s is ${a75}`);
});

check("gulls-count", "motion", "state().gulls holds 3 to 5 gulls with x, y above the horizon band", async ({ ev }) => {
  const g = (await ev(`${fresh(2)}, window.__scene.state().gulls`));
  assert(Array.isArray(g) && g.length >= 3 && g.length <= 5, `gull count ${g?.length}`);
  for (const x of g) {
    assert(fin(x.x) && fin(x.y), "gull needs numeric x and y");
    assert(x.y >= 40 && x.y <= 235 && x.x >= -60 && x.x <= 1020, `gull outside its band: ${x.x},${x.y}`);
  }
});

check("gulls-drift-bob", "motion", "gulls drift sideways and bob up and down", async ({ ev }) => {
  const r = await ev(() => {
    const s = window.__scene;
    s.manual(true); s.seed(9);
    let prev = s.state().gulls;
    const n = prev.length;
    const path = new Array(n).fill(0), lo = prev.map((g) => g.y), hi = prev.map((g) => g.y);
    for (let i = 0; i < 60; i++) {
      s.step(100);
      const cur = s.state().gulls;
      cur.forEach((g, k) => {
        const dx = g.x - prev[k].x;
        if (Math.abs(dx) < 100) path[k] += Math.abs(dx);
        lo[k] = Math.min(lo[k], g.y); hi[k] = Math.max(hi[k], g.y);
      });
      prev = cur;
    }
    return { drift: path, bob: hi.map((h, k) => h - lo[k]) };
  });
  assert(r.drift.filter((d) => d > 20).length >= 3, `drift per gull over 6 s: ${r.drift.map((d) => d.toFixed(0))}`);
  assert(r.bob.filter((d) => d > 2.5).length >= 3, `bob range per gull: ${r.bob.map((d) => d.toFixed(1))}`);
});

check("stars-appear", "motion", "stars: 0 at start, rising over time, 60 by 13 s", async ({ ev }) => {
  const r = await ev(() => {
    const s = window.__scene;
    s.manual(true); s.seed(4);
    const out = [s.state().stars];
    for (let i = 0; i < 13; i++) { s.step(1000); out.push(s.state().stars); }
    return out;
  });
  assert(r[0] <= 2, `stars at t=0: ${r[0]}`);
  assert(r.every((v, i) => i === 0 || v >= r[i - 1]), `stars count is not rising: ${r}`);
  assert(r[4] > r[0] && r[4] < r[13], `stars at 4 s: ${r[4]} (start ${r[0]}, end ${r[13]})`);
  assert(r[13] >= 50 && r[13] <= 60, `stars at 13 s: ${r[13]}`);
});

check("speed-builds-and-caps", "motion", "speed builds from 0 toward the wind limit (70 px/s) and never exceeds it", async ({ ev }) => {
  const r = await ev(() => {
    const s = window.__scene;
    s.manual(true); s.seed(6);
    const s0 = s.state().boat.speed;
    s.step(1000); const s1 = s.state().boat.speed;
    s.step(3000); const s4 = s.state().boat.speed;
    let max = 0;
    for (let i = 0; i < 120; i++) { s.step(250); max = Math.max(max, s.state().boat.speed); }
    return { s0, s1, s4, s30: s.state().boat.speed, max };
  });
  assert(r.s0 <= 0.5, `initial speed ${r.s0}`);
  assert(r.s1 > 3 && r.s1 < 55, `speed after 1 s: ${r.s1}`);
  assert(r.s4 > r.s1 + 5, `speed after 4 s (${r.s4}) must exceed speed after 1 s (${r.s1})`);
  assert(r.s30 >= 55, `speed after 34 s: ${r.s30}`);
  assert(r.max <= 70.5, `speed exceeded the cap: ${r.max}`);
});

check("speed-follows-wind", "motion", "sailing against the wind is clearly slower than sailing with it", async ({ ev }) => {
  const r = await ev(() => {
    const s = window.__scene;
    s.manual(true); s.seed(10);
    s.step(10000);
    const hi = s.state().boat.speed;
    s.press("ArrowRight"); s.step(3500); s.release("ArrowRight");
    s.step(12000);
    const st = s.state();
    return { hi, lo: st.boat.speed, h: st.boat.heading };
  });
  assert(r.hi >= 55, `speed before the turn ${r.hi}`);
  assert(near(r.h, Math.PI, 0.25), `heading after a 3.5 s right turn: ${r.h}`);
  assert(r.lo < r.hi * 0.7 && r.lo > 15, `speed against the wind ${r.lo} vs ${r.hi} with it`);
});

// ---------- controls group ----------
const steerCheck = (dir, key, sign) =>
  check(`steer-${dir}`, "controls", `holding ${key} for 0.5 s turns the heading by about ${sign > 0 ? "+" : "-"}0.45 rad`, async ({ ev }) => {
    const r = await ev(`(() => { const s = window.__scene; s.manual(true); s.seed(12); s.step(1000);
      const h0 = s.state().boat.heading; s.press("${key}"); s.step(500); s.release("${key}");
      const h1 = s.state().boat.heading; return [h0, h1]; })()`);
    const d = angDiff(r[1], r[0]);
    assert(near(d, sign * 0.45, 0.08), `heading changed by ${d.toFixed(3)} rad`);
  });
steerCheck("right", "ArrowRight", +1);
steerCheck("left", "ArrowLeft", -1);

check("heading-holds-without-input", "controls", "heading stays constant with no key held", async ({ ev }) => {
  const r = await ev(`(() => { const s = window.__scene; s.manual(true); s.seed(13); s.step(500);
    const a = s.state().boat.heading; s.step(4000); return [a, s.state().boat.heading]; })()`);
  assert(near(r[0], r[1], 0.002), `heading drifted from ${r[0]} to ${r[1]}`);
});

check("boat-in-bounds", "controls", "boat stays in x 70..890, y 300..480 whatever the input", async ({ ev }) => {
  const r = await ev(() => {
    const s = window.__scene;
    s.manual(true); s.seed(14);
    let minX = 1e9, maxX = -1e9, minY = 1e9, maxY = -1e9;
    const rec = () => {
      const b = s.state().boat;
      minX = Math.min(minX, b.x); maxX = Math.max(maxX, b.x);
      minY = Math.min(minY, b.y); maxY = Math.max(maxY, b.y);
    };
    const hold = (key, ms) => {
      if (key) s.press(key);
      for (let i = 0; i < ms / 250; i++) { s.step(250); rec(); }
      if (key) s.release(key);
    };
    hold(null, 20000);          // straight ahead into the right wall
    hold("ArrowRight", 9000);   // loop toward the viewer
    hold(null, 12000);
    hold("ArrowLeft", 9000);
    hold(null, 15000);
    let seed = 99;
    const rnd = () => (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296;
    for (let k = 0; k < 40; k++) hold(rnd() < 0.4 ? null : rnd() < 0.5 ? "ArrowLeft" : "ArrowRight", 500 + rnd() * 2500);
    return { minX, maxX, minY, maxY };
  });
  assert(r.maxX <= 890.6 && r.minX >= 69.4, `x range ${r.minX.toFixed(1)}..${r.maxX.toFixed(1)}`);
  assert(r.maxY <= 480.6 && r.minY >= 299.4, `y range ${r.minY.toFixed(1)}..${r.maxY.toFixed(1)}`);
  assert(r.maxX - r.minX > 150, "boat barely moved");
}, 20_000);

check("heel-follows-turn", "controls", "heel is positive while turning right, negative while turning left, near 0 when straight", async ({ ev }) => {
  const r = await ev(() => {
    const s = window.__scene;
    s.manual(true); s.seed(15); s.step(4000);
    const straight = s.state().boat.heel;
    s.press("ArrowRight"); s.step(1500); const right = s.state().boat.heel; s.release("ArrowRight");
    s.step(3000); const back = s.state().boat.heel;
    s.press("ArrowLeft"); s.step(1500); const left = s.state().boat.heel; s.release("ArrowLeft");
    return { straight, right, back, left };
  });
  assert(Math.abs(r.straight) < 0.03, `heel while straight ${r.straight}`);
  assert(r.right > 0.05 && r.right <= 0.36, `heel turning right ${r.right}`);
  assert(r.left < -0.05 && r.left >= -0.36, `heel turning left ${r.left}`);
  assert(Math.abs(r.back) < 0.03, `heel 3 s after release ${r.back}`);
});

check("pause-stops-time", "controls", "Escape pauses: t, boat and beam stand still; Escape again resumes", async ({ ev }) => {
  const r = await ev(() => {
    const s = window.__scene;
    s.manual(true); s.seed(16); s.step(1000);
    const a = s.state();
    s.press("Escape"); s.release("Escape");
    const p = s.state();
    s.press("ArrowRight"); s.step(1500); s.release("ArrowRight");
    const b = s.state();
    s.press("Escape"); s.release("Escape");
    const c0 = s.state();
    s.step(500);
    const c1 = s.state();
    return { a, p, b, c0, c1 };
  });
  assert(r.p.paused === true, "paused must be true after Escape");
  assert(near(r.b.t, r.a.t, 0.001), `t moved while paused: ${r.a.t} -> ${r.b.t}`);
  assert(near(r.b.boat.x, r.a.boat.x, 0.01) && near(r.b.boat.heading, r.a.boat.heading, 0.001), "boat moved or turned while paused");
  assert(near(r.b.beamAngle, r.a.beamAngle, 0.001), "beam moved while paused");
  assert(r.c0.paused === false, "second Escape must resume");
  assert(near(r.c1.t - r.c0.t, 0.5, 0.02), `t after resume advanced ${r.c1.t - r.c0.t}`);
});

check("real-keyboard-events", "controls", "real ArrowRight / Escape key events steer and pause", async ({ ev, page }) => {
  await ev(fresh(17));
  await ev(() => window.__scene.step(1000));
  const h0 = (await ev(() => window.__scene.state())).boat.heading;
  await page.keyboard.down("ArrowRight");
  await ev(() => window.__scene.step(500));
  await page.keyboard.up("ArrowRight");
  const h1 = (await ev(() => window.__scene.state())).boat.heading;
  assert(near(angDiff(h1, h0), 0.45, 0.09), `heading changed by ${angDiff(h1, h0).toFixed(3)} with real key events`);
  await page.keyboard.press("Escape");
  assert((await ev(() => window.__scene.state())).paused === true, "Escape key event did not pause");
  await page.keyboard.press("Escape");
  assert((await ev(() => window.__scene.state())).paused === false, "second Escape key event did not resume");
}, 15_000);

// ---------- render group ----------
const SCENE_SEED = 21;
const prep = (ev, ms = 9000) => ev(`(() => { const s = window.__scene; s.manual(true); s.seed(${SCENE_SEED}); s.step(${ms}); })()`);

check("pause-overlay-text", "render", "a visible 'Paused' label appears only while paused", async ({ ev, page }) => {
  await prep(ev, 2000);
  const before = await ev(async () => ({ t: await window.__h.texts(), d: document.body.innerText || "" }));
  assert(!/paused/i.test(before.t.join(" ") + before.d), "'Paused' is visible while running");
  await ev(() => window.__scene.press("Escape"));
  const during = await ev(async () => ({ t: await window.__h.texts(), d: document.body.innerText || "" }));
  assert(/\bpaused\b/i.test(during.t.join(" ") + " " + during.d), "no 'Paused' text drawn while paused");
  await ev(() => window.__scene.press("Escape"));
  const after = await ev(async () => ({ t: await window.__h.texts(), d: document.body.innerText || "" }));
  assert(!/paused/i.test(after.t.join(" ") + after.d), "'Paused' stays after resuming");
});

check("pause-overlay-dim", "render", "the paused frame is clearly darker than the running frame", async ({ ev }) => {
  await prep(ev, 3000);
  const a = await ev(async () => { await window.__h.frames(2); return window.__h.stats(0, 0, 960, 540).mean; });
  await ev(() => window.__scene.press("Escape"));
  const b = await ev(async () => { window.__scene.step(10); await window.__h.frames(2); return window.__h.stats(0, 0, 960, 540).mean; });
  await ev(() => window.__scene.press("Escape"));
  assert(b < a * 0.85, `mean luminance ${a.toFixed(1)} -> ${b.toFixed(1)} when paused`);
});

check("hud-text", "render", "HUD shows wind (14), speed, and the controls hint", async ({ ev }) => {
  await prep(ev, 3000);
  const r = await ev(async () => ({ t: (await window.__h.texts()).join(" | "), d: document.body.innerText || "" }));
  const all = r.t + " | " + r.d;
  assert(/wind/i.test(all) && /\b14\b/.test(all), "no wind label with the value 14");
  assert(/speed/i.test(all), "no speed label");
  assert(/esc/i.test(all) && (/steer|arrow|←|→/i.test(all)), "no controls hint naming Esc and the arrows");
});

check("sky-gradient", "render", "sky is dark at the top, bright at the horizon, with real variation", async ({ ev }) => {
  await prep(ev, 9000);
  const r = await ev(() => ({
    top: window.__h.stats(0, 2, 960, 14),
    low: window.__h.stats(600, 205, 780, 224),
    all: window.__h.stats(0, 0, 960, 220),
  }));
  assert(r.top.mean < 80, `top of the sky is too bright (${r.top.mean.toFixed(0)})`);
  assert(r.low.mean > 120, `sky at the horizon is too dark (${r.low.mean.toFixed(0)})`);
  assert(r.low.mean - r.top.mean > 60, "sky gradient too weak");
  assert(r.all.std > 25, `sky is flat (std ${r.all.std.toFixed(1)})`);
});

check("sun-glow", "render", "a warm glow sits on the horizon around x=0.30", async ({ ev }) => {
  await prep(ev, 9000);
  const r = await ev(() => ({ sun: window.__h.stats(248, 196, 328, 224), dark: window.__h.stats(0, 2, 200, 40) }));
  assert(r.sun.mean > 150, `glow area is dim (${r.sun.mean.toFixed(0)})`);
  assert(r.sun.r - r.sun.b > 45, `glow is not warm (r ${r.sun.r.toFixed(0)} b ${r.sun.b.toFixed(0)})`);
  assert(r.sun.mean > r.dark.mean + 90, "glow is not brighter than the upper sky");
});

check("horizon-edge", "render", "a clear horizon line at y=227 between sky and water", async ({ ev }) => {
  await prep(ev, 9000);
  const r = await ev(() => ({ a: window.__h.stats(650, 222, 780, 225), b: window.__h.stats(650, 230, 780, 233) }));
  assert(Math.abs(r.a.mean - r.b.mean) >= 12, `rows above/below y=227 differ by only ${Math.abs(r.a.mean - r.b.mean).toFixed(1)}`);
});

check("water-pixels", "render", "water has waves (variation), is darker than the sky glow, and darkens with depth", async ({ ev }) => {
  await prep(ev, 9000);
  const r = await ev(() => ({
    all: window.__h.stats(0, 300, 960, 530),
    near: window.__h.stats(330, 232, 560, 246),
    deep: window.__h.stats(330, 500, 560, 532),
    sky: window.__h.stats(250, 200, 330, 224),
  }));
  assert(r.all.std > 6, `water is flat (std ${r.all.std.toFixed(1)})`);
  assert(r.all.mean < 140, `water is too bright (${r.all.mean.toFixed(0)})`);
  assert(r.near.mean > r.deep.mean + 10, `water does not darken toward the viewer (${r.near.mean.toFixed(0)} vs ${r.deep.mean.toFixed(0)})`);
  assert(r.sky.mean > r.all.mean + 30, "water is as bright as the sky");
});

check("not-a-flat-canvas", "render", "the frame has many distinct colors", async ({ ev }) => {
  await prep(ev, 9000);
  const n = await ev(() => window.__h.distinct());
  assert(n >= 300, `only ${n} distinct colors`);
});

check("lighthouse-right-third", "render", "a bright lighthouse and wall stand in the right third", async ({ ev }) => {
  await prep(ev, 9000);
  const r = await ev(() => ({
    tower: window.__h.countBright(740, 70, 880, 256, 170),
    wallDark: window.__h.stats(640, 262, 940, 284),
    leftBright: window.__h.countBright(0, 70, 320, 150, 190),
  }));
  assert(r.tower >= 150, `few bright pixels at the lighthouse (${r.tower})`);
  assert(r.wallDark.mean < 110, `harbor wall is not dark (${r.wallDark.mean.toFixed(0)})`);
});

check("beam-lights-water", "render", "the beam brightens the water along its azimuth", async ({ ev }) => {
  const r = await ev(() => {
    const s = window.__scene;
    const box = () => window.__h.stats(365, 281, 395, 293).mean;
    const goTo = (target) => {
      s.manual(true); s.seed(23);
      for (let i = 0; i < 8; i++) {
        const a = s.state().beamAngle;
        if (Math.abs(a - target) < 0.02) break;
        const ahead = (((target - a) % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
        s.step(Math.max(5, Math.round((ahead / (2 * Math.PI)) * 8000)));
      }
      return s.state().beamAngle;
    };
    const lit = (goTo(2.91), box());
    const unlit = (goTo(1.91), box());
    return { lit, unlit };
  });
  if (process.env.HIDDEN_DEBUG) console.error('water', JSON.stringify(r));
  assert(r.lit - r.unlit >= 8, `water brightness under the beam ${r.lit.toFixed(1)} vs ${r.unlit.toFixed(1)} away from it`);
});

check("beam-lights-boat", "render", "the boat is brighter when the beam passes over it", async ({ ev }) => {
  const r = await ev(() => {
    const s = window.__scene;
    s.manual(true); s.seed(24);
    let tcap = -1;
    for (let i = 0; i < 600; i++) {
      const st0 = s.state();
      const d0 = Math.abs(angDiffH(st0.beamAngle, window.__h.boatAz(st0)));
      s.step(d0 > 0.6 ? 150 : 15);
      const st = s.state();
      if (Math.abs(angDiffH(st.beamAngle, window.__h.boatAz(st))) < 0.04) { tcap = st.t; break; }
    }
    function angDiffH(a, b) { let d = (a - b) % (2 * Math.PI); if (d > Math.PI) d -= 2 * Math.PI; if (d < -Math.PI) d += 2 * Math.PI; return d; }
    if (tcap < 0) return { err: "beam never reaches the boat's azimuth within 9 s" };
    const boxAt = (ms) => {
      s.seed(24); s.step(ms);
      return window.__h.stats(...window.__h.boatBox(s.state())).mean;
    };
    const lit = boxAt(Math.round(tcap * 1000));
    const unlit = boxAt(Math.round(tcap * 1000) - 1600);
    return { lit, unlit, tcap };
  });
  assert(!r.err, r.err);
  if (process.env.HIDDEN_DEBUG) console.error('boat', JSON.stringify(r));
  assert(r.lit - r.unlit >= 5, `boat box ${r.lit.toFixed(1)} while lit vs ${r.unlit.toFixed(1)} before (t=${r.tcap.toFixed(2)})`);
});

check("wake-behind-boat", "render", "a foam wake is visible behind the moving boat", async ({ ev }) => {
  const r = await ev(() => {
    const s = window.__scene;
    s.manual(true); s.seed(25); s.step(3500);
    const b = s.state().boat;
    const behind = window.__h.stats(b.x - 115, b.y - 3, b.x - 40, b.y + 9);
    const control = window.__h.stats(b.x - 115, b.y + 24, b.x - 40, b.y + 36);
    const ahead = window.__h.stats(b.x + 50, b.y - 3, b.x + 125, b.y + 9);
    return { behind: behind.mean, control: control.mean, ahead: ahead.mean, x: b.x };
  });
  if (process.env.HIDDEN_DEBUG) console.error('wake', JSON.stringify(r));
  assert(r.behind > r.control + 5 && r.behind > r.ahead + 4, `behind ${r.behind.toFixed(1)}, below ${r.control.toFixed(1)}, ahead ${r.ahead.toFixed(1)}`);
});

// ---------- perf group ----------
check("realtime-frame-time", "perf", "over 2 s of real-time running: update + draw takes under 30 ms per frame, at least 10 frames run, time advances", async ({ ev }) => {
  await ev(`(() => { const s = window.__scene; s.manual(false); s.seed(31); })()`);
  await ev(() => new Promise((r) => setTimeout(r, 400)));
  const measure = () =>
    ev(
      () =>
        new Promise((resolve) => {
          const t0 = performance.now();
          const sim0 = window.__scene.state().t;
          const iv = [];
          let last = t0;
          window.__cb.length = 0;
          window.__cbOn = true;
          const tick = (ts) => {
            const now = performance.now();
            iv.push(now - last);
            last = now;
            if (now - t0 < 2000) window.__raf0(tick);
            else {
              window.__cbOn = false;
              iv.sort((a, b) => a - b);
              const cb = window.__cb;
              resolve({
                med: iv[Math.floor(iv.length / 2)],
                n: iv.length,
                cb: cb.length ? cb.reduce((a, b) => a + b, 0) / cb.length : 0,
                dt: window.__scene.state().t - sim0,
              });
            }
          };
          window.__raf0(tick);
        }),
    );
  let r = await measure();
  if (r.n < 10 || r.cb >= 30) {
    const r2 = await measure(); // the machine may be busy: take the better of two runs
    if (r2.cb < r.cb) r = r2;
  }
  if (process.env.HIDDEN_DEBUG) console.error('frame', JSON.stringify(r));
  await ev(() => window.__scene.manual(true));
  assert(r.n >= 10, `only ${r.n} frames in 2 s (median interval ${r.med.toFixed(0)} ms)`);
  assert(r.cb < 30, `drawing code takes ${r.cb.toFixed(1)} ms per frame`);
  assert(r.dt > 0.8 && r.dt < 2.8, `sim time advanced ${r.dt.toFixed(2)} s in 2 s of real time`);
}, 20_000);

// ---------- runner ----------
function runBuild() {
  return new Promise((resolve) => {
    const child = spawn("npm", ["run", "build"], { cwd: WS, stdio: ["ignore", "pipe", "pipe"] });
    let log = "";
    child.stdout.on("data", (d) => (log += d));
    child.stderr.on("data", (d) => (log += d));
    const timer = setTimeout(() => {
      log += "\nbuild timed out";
      try { child.kill("SIGKILL"); } catch {}
    }, BUILD_TIMEOUT_MS);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ ok: code === 0 && fs.existsSync(path.join(WS, "dist", "index.html")), log });
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ ok: false, log: String(e) });
    });
  });
}

function startServer(dist) {
  const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".map": "application/json" };
  const server = http.createServer((req, res) => {
    let p = decodeURIComponent((req.url || "/").split("?")[0]);
    if (p === "/") p = "/index.html";
    const f = path.join(dist, path.normalize(p));
    if (!f.startsWith(dist) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) {
      res.statusCode = 404;
      return res.end("not found");
    }
    res.setHeader("content-type", types[path.extname(f)] || "application/octet-stream");
    res.end(fs.readFileSync(f));
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

const withTimeout = (p, ms, label) =>
  new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timeout after ${ms} ms${label ? " (" + label + ")" : ""}`)), ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });

function failAll(reason) {
  for (const c of CHECKS) tests.push({ id: c.id, title: c.title, group: c.group, status: "failed", error: reason });
}

async function main() {
  const watchdog = setTimeout(() => {
    for (const c of CHECKS) if (!tests.find((t) => t.id === c.id)) tests.push({ id: c.id, title: c.title, group: c.group, status: "failed", error: "global time limit" });
    writeResult();
    process.exit(0);
  }, TOTAL_BUDGET_MS + 12_000);
  watchdog.unref?.();

  const build = await runBuild();
  buildOk = build.ok;
  if (!build.ok) {
    failAll("build failed: " + build.log.split("\n").slice(-6).join(" ").slice(0, 300));
    return;
  }

  let pw;
  try {
    pw = await import(pathToFileURL(path.resolve(HERE, "../../../../node_modules/playwright/index.mjs")).href);
  } catch {
    try {
      pw = await import(pathToFileURL("/Users/purabola/code/foreman-mcp/bench/node_modules/playwright/index.mjs").href);
    } catch (e) {
      failAll("playwright not available: " + e.message);
      return;
    }
  }

  const server = await startServer(path.join(WS, "dist"));
  const origin = `http://127.0.0.1:${server.address().port}`;
  let browser;
  try {
    browser = await withTimeout(pw.chromium.launch({ channel: "chrome", headless: true, args: ["--disable-gpu", "--disable-accelerated-2d-canvas"] }), 30_000, "launch");
  } catch (e) {
    failAll("browser launch failed: " + e.message);
    server.close();
    return;
  }

  const ctxInfo = { errors: [], external: [] };
  let context = null;
  let page = null;
  const openPage = async () => {
    if (context) await context.close().catch(() => {});
    context = await browser.newContext({ viewport: { width: 960, height: 540 }, deviceScaleFactor: 1 });
    await context.addInitScript(INIT);
    page = await context.newPage();
    page.on("console", (m) => {
      if (m.type() === "error") ctxInfo.errors.push(`console: ${m.text()}`.slice(0, 200));
    });
    page.on("pageerror", (e) => ctxInfo.errors.push(`pageerror: ${e.message}`.slice(0, 200)));
    page.on("request", (r) => {
      const u = r.url();
      if (!u.startsWith(origin) && !/^(data|blob|about):/.test(u)) ctxInfo.external.push(u.slice(0, 120));
    });
    await page.goto(origin + "/", { waitUntil: "load", timeout: 15_000 });
    await page.waitForTimeout(250);
  };

  try {
    await withTimeout(openPage(), 25_000, "open page");
  } catch (e) {
    failAll("page did not load: " + e.message);
    await browser.close().catch(() => {});
    server.close();
    return;
  }

  let hangs = 0;
  const deadline = T0 + TOTAL_BUDGET_MS;
  // errors and network are judged over the whole run, so they go last
  if (process.env.HIDDEN_ONLY) {
    const keep = new Set(process.env.HIDDEN_ONLY.split(","));
    for (let i = CHECKS.length - 1; i >= 0; i--) if (!keep.has(CHECKS[i].id) && !keep.has(CHECKS[i].group)) CHECKS.splice(i, 1);
  }
  const late = new Set(["no-console-errors", "no-external-network"]);
  CHECKS.sort((a, b) => (late.has(a.id) ? 1 : 0) - (late.has(b.id) ? 1 : 0));
  for (const c of CHECKS) {
    const rec = { id: c.id, title: c.title, group: c.group, status: "failed", error: null };
    tests.push(rec);
    if (Date.now() > deadline) {
      rec.error = "skipped: global time limit";
      continue;
    }
    if (hangs >= 3) {
      rec.error = "skipped: the page keeps hanging";
      continue;
    }
    const ms = hangs >= 2 ? Math.min(c.ms, 5000) : c.ms; // a hung page: stop spending long timeouts
    const ev = (fn, a) => withTimeout(typeof fn === "string" ? page.evaluate(fn) : page.evaluate(fn, a), ms, "evaluate");
    try {
      await withTimeout(c.run({ ev, page, ctx: ctxInfo }), ms + 500, c.id);
      rec.status = "passed";
      hangs = 0;
    } catch (e) {
      rec.error = String(e?.message ?? e).split("\n")[0].slice(0, 300);
      if (/timeout after/.test(rec.error)) {
        hangs++;
        // the page may be stuck in a loop: start over with a fresh one
        try { await withTimeout(openPage(), 20_000, "reopen"); } catch {}
      }
    }
  }

  // ----- screenshots -----
  if (SHOTS) {
    fs.mkdirSync(SHOTS, { recursive: true });
    const shot = async (name) => {
      const file = path.join(SHOTS, name);
      try {
        await withTimeout(page.screenshot({ path: file }), 10_000, "screenshot");
        shots.push(file);
      } catch {}
    };
    let ok = true;
    const ev = (fn, a) => withTimeout(typeof fn === "string" ? page.evaluate(fn) : page.evaluate(fn, a), 15_000, "shots");
    try {
      await withTimeout(openPage(), 20_000, "reopen");
    } catch { ok = false; }
    try {
      if (!ok) throw new Error("no page");
      await ev(() => { const s = window.__scene; s.manual(true); s.seed(42); s.step(1200); });
      await shot("01-start.png");
      await ev(() => { const s = window.__scene; s.press("ArrowLeft"); s.step(6000); });
      await shot("02-steering-left-6s.png");
      await ev(() => {
        const s = window.__scene;
        const d = (a, b) => { let x = (a - b) % (2 * Math.PI); if (x > Math.PI) x -= 2 * Math.PI; if (x < -Math.PI) x += 2 * Math.PI; return x; };
        for (let i = 0; i < 600; i++) {
          const st0 = s.state();
          s.step(Math.abs(d(st0.beamAngle, window.__h.boatAz(st0))) > 0.6 ? 150 : 15);
          const st = s.state();
          if (Math.abs(d(st.beamAngle, window.__h.boatAz(st))) < 0.04) break;
        }
      });
      await shot("03-beam-over-boat.png");
      await ev(() => { const s = window.__scene; s.release("ArrowLeft"); s.press("Escape"); s.step(10); });
      await ev(() => window.__h.frames(2));
      await shot("04-paused.png");
    } catch {
      // hook missing or broken: save whatever the page shows, once per missing shot name
      const names = ["01-start.png", "02-steering-left-6s.png", "03-beam-over-boat.png", "04-paused.png"];
      try { await withTimeout(openPage(), 20_000, "reopen"); await page.waitForTimeout(800); } catch {}
      for (const n of names) if (!shots.some((s) => s.endsWith(n))) await shot(n);
    }
  }

  await browser.close().catch(() => {});
  server.close();
}

main()
  .catch((e) => {
    for (const c of CHECKS) if (!tests.find((t) => t.id === c.id)) tests.push({ id: c.id, title: c.title, group: c.group, status: "failed", error: "runner error: " + String(e?.message ?? e).slice(0, 200) });
  })
  .finally(() => {
    writeResult();
    process.exit(0);
  });

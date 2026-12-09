import {
  W,
  H,
  HORIZON,
  LIGHT_X,
  LIGHT_BASE_Y,
  GROUND_SQUASH,
  WIND_KN,
  MAX_SPEED,
  Sim,
  mulberry32,
} from "./sim";

const TAU = Math.PI * 2;
const SUN_X = 288;
const LANTERN_Y = 98;

type Ctx = CanvasRenderingContext2D;

// ---------- helpers ----------
const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));
function angDiff(a: number, b: number): number {
  let d = (a - b) % TAU;
  if (d > Math.PI) d -= TAU;
  if (d < -Math.PI) d += TAU;
  return d;
}
function mkCanvas(): [HTMLCanvasElement, Ctx] {
  const c = document.createElement("canvas");
  c.width = W;
  c.height = H;
  return [c, c.getContext("2d")!];
}
export function boatScale(y: number): number {
  return 0.62 + (0.55 * (y - 300)) / 180;
}

// ---------- static layers ----------
let skyBg: HTMLCanvasElement | null = null;
let skyFg: HTMLCanvasElement | null = null;
let harborFg: HTMLCanvasElement | null = null;
let vignette: HTMLCanvasElement | null = null;
let waterBg: HTMLCanvasElement | null = null;
let glints: { az: number; s: number; ph: number }[] = [];

function buildSky(): void {
  const [c, g] = mkCanvas();
  const sky = g.createLinearGradient(0, 0, 0, HORIZON);
  sky.addColorStop(0, "#081522");
  sky.addColorStop(0.3, "#12304a");
  sky.addColorStop(0.58, "#46506d");
  sky.addColorStop(0.78, "#c4685c");
  sky.addColorStop(0.92, "#f59a62");
  sky.addColorStop(1, "#ffd28c");
  g.fillStyle = sky;
  g.fillRect(0, 0, W, HORIZON + 1);
  skyBg = c;
}

function cloud(g: Ctx, x: number, y: number, w: number, h: number, hot: string, cool: string, a: number, seed: number) {
  const r = mulberry32(seed);
  const n = 6;
  for (let i = 0; i < n; i++) {
    const cx = x + (i / (n - 1) - 0.5) * w * 0.8 + (r() - 0.5) * w * 0.1;
    const cy = y + (r() - 0.5) * h * 0.8;
    const rw = w * (0.18 + r() * 0.16);
    const rh = h * (0.7 + r() * 0.6);
    g.save();
    g.translate(cx, cy);
    g.scale(rw / rh, 1);
    const gr = g.createRadialGradient(0, 0, 0, 0, 0, rh);
    gr.addColorStop(0, hot);
    gr.addColorStop(0.55, cool);
    gr.addColorStop(1, "rgba(0,0,0,0)");
    g.globalAlpha = a;
    g.fillStyle = gr;
    g.beginPath();
    g.arc(0, 0, rh, 0, TAU);
    g.fill();
    g.restore();
  }
}

function buildSkyFg(): void {
  const [c, g] = mkCanvas();
  g.save();
  g.beginPath();
  g.rect(0, 0, W, HORIZON);
  g.clip();
  // broad glow behind the sun
  const glow = g.createRadialGradient(SUN_X, HORIZON + 10, 10, SUN_X, HORIZON + 10, 330);
  glow.addColorStop(0, "rgba(255,226,150,0.95)");
  glow.addColorStop(0.18, "rgba(255,176,102,0.65)");
  glow.addColorStop(0.5, "rgba(236,110,84,0.26)");
  glow.addColorStop(1, "rgba(220,90,90,0)");
  g.fillStyle = glow;
  g.fillRect(0, 0, W, HORIZON);
  // clouds: hot undersides facing the sun, cool backs
  cloud(g, 150, 156, 330, 13, "rgba(255,150,96,1)", "rgba(190,96,100,0.8)", 0.5, 11);
  cloud(g, 470, 132, 300, 10, "rgba(255,134,96,1)", "rgba(150,90,116,0.8)", 0.42, 21);
  cloud(g, 700, 178, 380, 12, "rgba(255,176,110,1)", "rgba(206,112,104,0.8)", 0.5, 31);
  cloud(g, 80, 104, 240, 9, "rgba(214,124,120,1)", "rgba(98,84,124,0.8)", 0.34, 41);
  cloud(g, 400, 188, 190, 8, "rgba(255,186,120,1)", "rgba(230,120,96,0.8)", 0.55, 51);
  cloud(g, 820, 86, 280, 10, "rgba(160,112,140,1)", "rgba(64,72,112,0.8)", 0.32, 61);
  cloud(g, 590, 100, 200, 7, "rgba(190,110,120,1)", "rgba(80,76,118,0.8)", 0.3, 71);
  // sun: a flattened disc, cut by the horizon
  const disc = g.createLinearGradient(0, HORIZON - 34, 0, HORIZON + 6);
  disc.addColorStop(0, "#fff0b8");
  disc.addColorStop(1, "#ffb458");
  g.fillStyle = disc;
  g.beginPath();
  g.arc(SUN_X, HORIZON + 12, 46, 0, TAU);
  g.fill();
  // horizontal haze bands across the sun
  g.fillStyle = "rgba(240,130,80,0.5)";
  for (const dy of [-12, -5, 1]) g.fillRect(SUN_X - 60, HORIZON + dy, 120, 1.6);
  // haze right at the horizon
  const hz = g.createLinearGradient(0, HORIZON - 26, 0, HORIZON);
  hz.addColorStop(0, "rgba(255,200,140,0)");
  hz.addColorStop(1, "rgba(255,210,150,0.45)");
  g.fillStyle = hz;
  g.fillRect(0, HORIZON - 26, W, 26);
  // far islands
  const island = (x0: number, x1: number, peak: number, col0: string, col1: string, seed: number) => {
    const r = mulberry32(seed);
    const o1 = r() * 6;
    const o2 = r() * 6;
    const gr = g.createLinearGradient(0, HORIZON - peak, 0, HORIZON);
    gr.addColorStop(0, col0);
    gr.addColorStop(1, col1);
    g.fillStyle = gr;
    g.beginPath();
    g.moveTo(x0, HORIZON + 1);
    for (let x = x0; x <= x1; x += 3) {
      const u = (x - x0) / (x1 - x0);
      const env = Math.pow(Math.sin(Math.PI * u), 0.8);
      const bump = 0.8 + 0.2 * Math.sin(x * 0.05 + o1) + 0.12 * Math.sin(x * 0.17 + o2);
      g.lineTo(x, HORIZON - peak * env * bump);
    }
    g.lineTo(x1, HORIZON + 1);
    g.closePath();
    g.fill();
  };
  island(-20, 215, 24, "#2d3556", "#6a4a68", 3);
  island(430, 560, 9, "#4c5176", "#9a6070", 5);
  island(560, 640, 5, "#5c5a80", "#b0707a", 7);
  g.restore();
  skyFg = c;
}

function stoneWall(g: Ctx): void {
  const x0 = 560;
  // face
  const face = g.createLinearGradient(0, 252, 0, 290);
  face.addColorStop(0, "#464658");
  face.addColorStop(0.5, "#2c2f43");
  face.addColorStop(1, "#151827");
  g.fillStyle = face;
  g.beginPath();
  g.moveTo(x0 + 12, 252);
  g.lineTo(W, 252);
  g.lineTo(W, 290);
  g.lineTo(x0, 290);
  g.lineTo(x0 - 4, 262);
  g.closePath();
  g.fill();
  // stone joints
  g.strokeStyle = "rgba(10,12,22,0.7)";
  g.lineWidth = 1;
  const rows = [260, 268, 276, 284];
  rows.forEach((y, i) => {
    g.beginPath();
    g.moveTo(x0 - 4, y + 0.5);
    g.lineTo(W, y + 0.5);
    g.stroke();
    for (let x = x0 + (i % 2) * 11; x < W; x += 22) {
      g.beginPath();
      g.moveTo(x + 0.5, y - 8);
      g.lineTo(x + 0.5, y);
      g.stroke();
    }
  });
  // sun-warmed upper lip + walkway
  const top = g.createLinearGradient(x0, 0, W, 0);
  top.addColorStop(0, "#d79a78");
  top.addColorStop(0.45, "#8c7480");
  top.addColorStop(1, "#4d4c62");
  g.fillStyle = top;
  g.beginPath();
  g.moveTo(x0 + 12, 247);
  g.lineTo(W, 247);
  g.lineTo(W, 253);
  g.lineTo(x0 + 6, 253);
  g.closePath();
  g.fill();
  g.fillStyle = "rgba(255,214,160,0.55)";
  g.fillRect(x0 + 12, 247, W - x0 - 12, 1);
  // sun-side warm wash on the face
  const wash = g.createLinearGradient(x0, 0, W, 0);
  wash.addColorStop(0, "rgba(255,150,100,0.32)");
  wash.addColorStop(0.6, "rgba(255,150,100,0)");
  g.fillStyle = wash;
  g.fillRect(x0 - 4, 253, W - x0, 37);
  // bollards
  g.fillStyle = "#1a1d2c";
  for (const bx of [640, 700, 880]) {
    g.fillRect(bx, 241, 6, 6);
    g.fillRect(bx - 1, 240, 8, 2);
  }
  // lamp posts
  for (const lx of [596, 748]) {
    g.fillStyle = "#1a1d2c";
    g.fillRect(lx - 1, 228, 2, 20);
    g.fillRect(lx - 4, 226, 8, 3);
    const lg = g.createRadialGradient(lx, 230, 0, lx, 230, 26);
    lg.addColorStop(0, "rgba(255,214,140,0.8)");
    lg.addColorStop(1, "rgba(255,180,100,0)");
    g.fillStyle = lg;
    g.fillRect(lx - 26, 204, 52, 52);
    g.fillStyle = "#ffe7ae";
    g.beginPath();
    g.arc(lx, 230, 2.4, 0, TAU);
    g.fill();
  }
}

function tower(g: Ctx): void {
  const baseY = 252;
  const topY = 118;
  const hw = (y: number) => 11 + (6 * (y - topY)) / (baseY - topY);
  const bands = 5;
  const bh = (baseY - topY) / bands;
  for (let i = 0; i < bands; i++) {
    const yb = baseY - i * bh;
    const yt = yb - bh;
    g.fillStyle = i % 2 === 0 ? "#eadfcf" : "#c3432f";
    g.beginPath();
    g.moveTo(LIGHT_X - hw(yb), yb);
    g.lineTo(LIGHT_X + hw(yb), yb);
    g.lineTo(LIGHT_X + hw(yt), yt);
    g.lineTo(LIGHT_X - hw(yt), yt);
    g.closePath();
    g.fill();
  }
  // shading: warm on the sun side, deep blue on the far side
  const sh = g.createLinearGradient(LIGHT_X - 17, 0, LIGHT_X + 17, 0);
  sh.addColorStop(0, "rgba(255,170,110,0.4)");
  sh.addColorStop(0.45, "rgba(255,170,110,0)");
  sh.addColorStop(1, "rgba(14,18,44,0.68)");
  g.fillStyle = sh;
  g.beginPath();
  g.moveTo(LIGHT_X - hw(baseY), baseY);
  g.lineTo(LIGHT_X + hw(baseY), baseY);
  g.lineTo(LIGHT_X + hw(topY), topY);
  g.lineTo(LIGHT_X - hw(topY), topY);
  g.closePath();
  g.fill();
  // windows + door
  g.fillStyle = "#1e2236";
  for (const wy of [160, 204]) g.fillRect(LIGHT_X - 2, wy, 4, 8);
  g.beginPath();
  g.moveTo(LIGHT_X - 4, baseY);
  g.lineTo(LIGHT_X - 4, 238);
  g.arc(LIGHT_X, 238, 4, Math.PI, 0);
  g.lineTo(LIGHT_X + 4, baseY);
  g.fill();
  // gallery and rail
  g.fillStyle = "#222738";
  g.fillRect(LIGHT_X - 17, 113, 34, 5);
  g.fillRect(LIGHT_X - 19, 111, 38, 2);
  g.strokeStyle = "#222738";
  g.lineWidth = 1;
  for (let x = LIGHT_X - 17; x <= LIGHT_X + 17; x += 4.25) {
    g.beginPath();
    g.moveTo(x, 106);
    g.lineTo(x, 111);
    g.stroke();
  }
  g.beginPath();
  g.moveTo(LIGHT_X - 17, 106.5);
  g.lineTo(LIGHT_X + 17, 106.5);
  g.stroke();
  // lantern frame and roof
  g.fillStyle = "#222738";
  g.fillRect(LIGHT_X - 9, 90, 18, 2);
  g.fillRect(LIGHT_X - 9, 104, 18, 2);
  g.beginPath();
  g.moveTo(LIGHT_X - 12, 90);
  g.lineTo(LIGHT_X + 12, 90);
  g.lineTo(LIGHT_X, 76);
  g.closePath();
  g.fill();
  g.fillRect(LIGHT_X - 1, 68, 2, 9);
}

function buildHarbor(): void {
  const [c, g] = mkCanvas();
  stoneWall(g);
  tower(g);
  harborFg = c;
}

function init(): void {
  if (skyBg) return;
  buildSky();
  buildSkyFg();
  buildHarbor();
  const r = mulberry32(99);
  glints = [];
  for (let i = 0; i < 170; i++) {
    glints.push({ az: 0.12 + r() * (Math.PI - 0.24), s: 90 + r() * 640, ph: r() * TAU });
  }
}

// ---------- dynamic layers ----------
function drawStars(g: Ctx, sim: Sim): void {
  for (const s of sim.stars) {
    const a = sim.starAlpha(s);
    if (a <= 0) continue;
    const tw = 0.82 + 0.18 * Math.sin(sim.t * 2.1 + s.tw);
    // fade near the lower, brighter sky
    const low = 1 - clamp((s.y - 70) / 90, 0, 1) * 0.8;
    g.globalAlpha = a * tw * low;
    g.fillStyle = s.warm ? "#ffe2b4" : "#d6e6ff";
    g.beginPath();
    g.arc(s.x, s.y, s.r, 0, TAU);
    g.fill();
    if (s.r > 1.4) {
      g.globalAlpha *= 0.4;
      g.fillRect(s.x - 3.2, s.y - 0.4, 6.4, 0.8);
      g.fillRect(s.x - 0.4, s.y - 3.2, 0.8, 6.4);
    }
  }
  g.globalAlpha = 1;
}

function beamPoint(ox: number, oy: number, s: number, az: number): [number, number] {
  return [ox + s * Math.cos(az), oy + GROUND_SQUASH * s * Math.sin(az)];
}

function drawSkyBeam(g: Ctx, a: number, fac: number): void {
  g.save();
  g.globalCompositeOperation = "lighter";
  g.beginPath();
  g.rect(0, 0, W, HORIZON + 40);
  g.clip();
  const pass = (w: number, alpha: number) => {
    const [ex, ey] = beamPoint(LIGHT_X, LANTERN_Y, 820, a);
    const [x1, y1] = beamPoint(LIGHT_X, LANTERN_Y, 820, a - w);
    const [x2, y2] = beamPoint(LIGHT_X, LANTERN_Y, 820, a + w);
    const gr = g.createLinearGradient(LIGHT_X, LANTERN_Y, ex, ey);
    const k = (0.5 + 0.5 * fac) * alpha;
    gr.addColorStop(0, `rgba(255,238,184,${k})`);
    gr.addColorStop(0.35, `rgba(255,222,160,${k * 0.55})`);
    gr.addColorStop(1, "rgba(255,210,150,0)");
    g.fillStyle = gr;
    g.beginPath();
    g.moveTo(LIGHT_X, LANTERN_Y);
    g.lineTo(x1, y1);
    g.lineTo(x2, y2);
    g.closePath();
    g.fill();
  };
  pass(0.26, 0.2);
  pass(0.1, 0.42);
  g.restore();
}

interface Ridge {
  base: number;
  amp: number;
  len: number;
  speed: number;
  layer: 0 | 1 | 2;
  dark: number;
  crest: number;
  phase: number;
}
const RIDGES: Ridge[] = [];
(() => {
  const defs: [0 | 1 | 2, number[], number, number, number, number, number, number][] = [
    // layer, baselines, ampFrom, ampTo, lenFrom, lenTo, speed, crestAlpha
    [0, [238, 249, 262, 277], 1.4, 2.6, 46, 72, 6, 0.55],
    [1, [304, 328, 355, 386], 3, 5.2, 120, 165, 15, 0.34],
    [2, [420, 456, 494, 532], 7, 11, 240, 310, 32, 0.3],
  ];
  let i = 0;
  for (const [layer, bases, a0, a1, l0, l1, speed, crest] of defs) {
    bases.forEach((base, k) => {
      const u = k / (bases.length - 1);
      RIDGES.push({
        base,
        amp: a0 + (a1 - a0) * u,
        len: l0 + (l1 - l0) * u,
        speed,
        layer,
        dark: 0.11 + layer * 0.02 + u * 0.03,
        crest,
        phase: i * 1.7,
      });
      i++;
    });
  }
})();

function ridgeY(r: Ridge, x: number, t: number): number {
  const p = ((x + r.speed * t) / r.len) * TAU + r.phase;
  return (
    r.base +
    r.amp * Math.sin(t * 0.55 + r.phase) * 0.5 +
    r.amp * (Math.sin(p) * 0.7 + Math.sin(p * 2.3 + 1.3) * 0.3)
  );
}

function drawRidge(g: Ctx, r: Ridge, t: number): void {
  const step = r.layer === 0 ? 6 : r.layer === 1 ? 8 : 10;
  g.beginPath();
  g.moveTo(0, H);
  for (let x = 0; x <= W + step; x += step) g.lineTo(x, ridgeY(r, x, t));
  g.lineTo(W + step, H);
  g.closePath();
  g.fillStyle = `rgba(6,24,38,${r.dark})`;
  g.fill();
  // crest light: warm toward the sun, teal elsewhere
  const cg = g.createLinearGradient(0, 0, W, 0);
  const a = r.crest;
  cg.addColorStop(0, `rgba(150,200,214,${a * 0.6})`);
  cg.addColorStop(SUN_X / W, `rgba(255,206,150,${a * 1.5})`);
  cg.addColorStop(0.6, `rgba(150,196,214,${a * 0.7})`);
  cg.addColorStop(LIGHT_X / W, `rgba(255,236,190,${a * 1.1})`);
  cg.addColorStop(1, `rgba(140,184,206,${a * 0.6})`);
  g.strokeStyle = cg;
  g.lineWidth = r.layer === 0 ? 1 : r.layer === 1 ? 1.6 : 2.6;
  g.beginPath();
  for (let x = 0; x <= W + step; x += step) {
    const y = ridgeY(r, x, t);
    if (x === 0) g.moveTo(x, y);
    else g.lineTo(x, y);
  }
  g.stroke();
}

function sunColumn(g: Ctx, t: number): void {
  g.save();
  g.globalCompositeOperation = "lighter";
  for (let y = HORIZON + 3; y < HORIZON + 190; y += 3.2) {
    const d = (y - HORIZON) / 190;
    const w =
      (14 + d * 150) * (0.2 + 0.8 * Math.abs(Math.sin(y * 0.83 + t * (1.1 + d)) * Math.cos(y * 0.21 - t * 0.7)));
    const jit = Math.sin(y * 0.31 + t * 0.9) * (2 + d * 22);
    const al = 0.78 * Math.pow(1 - d, 1.35);
    g.fillStyle = d < 0.35 ? `rgba(255,226,160,${al})` : `rgba(255,170,100,${al})`;
    g.fillRect(SUN_X + jit - w / 2, y, w, 1.6 + d * 1.6);
  }
  g.restore();
}

function lighthouseColumn(g: Ctx, t: number, fac: number): void {
  g.save();
  g.globalCompositeOperation = "lighter";
  for (let y = 294; y < H; y += 4.4) {
    const d = (y - 294) / (H - 294);
    const w = (7 + d * 18) * (0.25 + 0.75 * Math.abs(Math.sin(y * 1.07 + t * 2.1) * Math.cos(y * 0.33 + t)));
    const jit = Math.sin(y * 0.4 + t * 1.2) * (2 + d * 9);
    const al = (0.14 + 0.5 * fac) * (1 - d * 0.8);
    g.fillStyle = `rgba(255,232,170,${al})`;
    g.fillRect(LIGHT_X + jit - w / 2, y, w, 1.5 + d * 1.8);
  }
  // dark reflection of the wall and tower base
  g.globalCompositeOperation = "source-over";
  const wg = g.createLinearGradient(0, 290, 0, 330);
  wg.addColorStop(0, "rgba(8,12,22,0.55)");
  wg.addColorStop(1, "rgba(8,12,22,0)");
  g.fillStyle = wg;
  g.beginPath();
  g.moveTo(556, 290);
  for (let x = 556; x <= W; x += 8) g.lineTo(x, 290);
  for (let x = W; x >= 556; x -= 8) g.lineTo(x, 322 + Math.sin(x * 0.12 + t * 1.5) * 3);
  g.closePath();
  g.fill();
  g.restore();
}

function beamOnWater(g: Ctx, a: number, t: number): void {
  g.save();
  g.beginPath();
  g.rect(0, HORIZON, W, H - HORIZON);
  g.clip();
  g.globalCompositeOperation = "lighter";
  const w = 0.1;
  const S = 780;
  const [ex, ey] = beamPoint(LIGHT_X, LIGHT_BASE_Y, S, a);
  const [x1, y1] = beamPoint(LIGHT_X, LIGHT_BASE_Y, S, a - w);
  const [x2, y2] = beamPoint(LIGHT_X, LIGHT_BASE_Y, S, a + w);
  const gr = g.createLinearGradient(LIGHT_X, LIGHT_BASE_Y, ex, ey);
  gr.addColorStop(0, "rgba(255,230,160,0)");
  gr.addColorStop(0.1, "rgba(255,230,160,0.22)");
  gr.addColorStop(0.35, "rgba(255,226,150,0.36)");
  gr.addColorStop(0.7, "rgba(255,214,140,0.26)");
  gr.addColorStop(1, "rgba(255,210,130,0)");
  g.fillStyle = gr;
  g.beginPath();
  g.moveTo(LIGHT_X, LIGHT_BASE_Y);
  g.lineTo(x1, y1);
  g.lineTo(x2, y2);
  g.closePath();
  g.fill();
  // sparkles on fixed bits of water, lit while the beam sweeps over them
  for (const gl of glints) {
    const k = 1 - Math.abs(angDiff(a, gl.az)) / (w * 1.25);
    if (k <= 0) continue;
    const [px, py] = beamPoint(LIGHT_X, LIGHT_BASE_Y, gl.s, gl.az);
    if (py < HORIZON + 4 || py > H) continue;
    const tw = 0.55 + 0.45 * Math.sin(t * 9 + gl.ph);
    const len = 3 + (py - HORIZON) / 26;
    g.fillStyle = `rgba(255,246,210,${k * tw * 0.95})`;
    g.fillRect(px - len / 2, py, len, 1.4 + (py - HORIZON) / 150);
  }
  g.restore();
}

function drawWake(g: Ctx, sim: Sim): void {
  const t = sim.t;
  const pts = sim.wake;
  if (pts.length < 2) return;
  g.save();
  // V lines
  for (const side of [-1, 1]) {
    g.beginPath();
    let started = false;
    for (const p of pts) {
      const age = t - p.t;
      const sc = boatScale(p.y);
      const off = (2 + age * 8) * sc * side;
      const x = p.x - Math.sin(p.h) * off;
      const y = p.y + Math.cos(p.h) * off * 0.5;
      if (!started) {
        g.moveTo(x, y);
        started = true;
      } else g.lineTo(x, y);
    }
    g.strokeStyle = "rgba(236,244,244,0.2)";
    g.lineWidth = 1.2;
    g.stroke();
  }
  // foam blobs
  for (const p of pts) {
    const age = t - p.t;
    const life = 1 - age / 2.6;
    if (life <= 0) continue;
    const sc = boatScale(p.y);
    const rx = (3 + age * 6) * sc;
    g.fillStyle = `rgba(246,244,236,${0.4 * Math.pow(life, 1.7)})`;
    g.beginPath();
    g.ellipse(p.x, p.y + 1, rx, rx * 0.3, 0, 0, TAU);
    g.fill();
  }
  g.restore();
}

// ---------- boat ----------
function hullPath(g: Ctx): void {
  g.beginPath();
  g.moveTo(-36, -11);
  g.quadraticCurveTo(0, -8, 43, -16);
  g.quadraticCurveTo(38, 0, 22, 6);
  g.quadraticCurveTo(0, 11, -26, 5);
  g.quadraticCurveTo(-34, 0, -36, -11);
  g.closePath();
}

function boatBody(g: Ctx, t: number, lit: number): void {
  // sails first (behind hull edge)
  const sway = Math.sin(t * 2.6) * 1.2;
  // jib
  const jib = new Path2D();
  jib.moveTo(1.5, -86);
  jib.quadraticCurveTo(27 + sway, -52, 41, -19);
  jib.lineTo(1.5, -19);
  jib.closePath();
  // mainsail
  const main = new Path2D();
  main.moveTo(-3, -89);
  main.quadraticCurveTo(-25 + sway, -56, -34, -20);
  main.lineTo(-3, -20);
  main.closePath();
  const jg = g.createLinearGradient(0, 0, 42, 0);
  jg.addColorStop(0, "#ffe6bc");
  jg.addColorStop(1, "#e6a98e");
  g.fillStyle = jg;
  g.fill(jib);
  const mg = g.createLinearGradient(-34, 0, -3, 0);
  mg.addColorStop(0, "#a98aa6");
  mg.addColorStop(1, "#f4d3aa");
  g.fillStyle = mg;
  g.fill(main);
  // seams
  g.strokeStyle = "rgba(120,86,104,0.4)";
  g.lineWidth = 0.7;
  for (const k of [0.3, 0.55, 0.8]) {
    g.beginPath();
    g.moveTo(-3, -20 - 66 * k);
    g.quadraticCurveTo(-14 - 6 * k, -20 - 66 * k + 2, -3 - 31 * (1 - k) * 0.95, -20 - 4 * k);
    g.stroke();
  }
  if (lit > 0) {
    g.fillStyle = `rgba(255,246,214,${0.6 * lit})`;
    g.fill(main);
    g.fill(jib);
  }
  // mast, boom, stay
  g.strokeStyle = "#232734";
  g.lineCap = "round";
  g.lineWidth = 2.2;
  g.beginPath();
  g.moveTo(-1, -12);
  g.lineTo(-1, -92);
  g.stroke();
  g.lineWidth = 1.8;
  g.beginPath();
  g.moveTo(-1, -20);
  g.lineTo(-35, -19);
  g.stroke();
  g.lineWidth = 0.8;
  g.strokeStyle = "rgba(35,39,52,0.8)";
  g.beginPath();
  g.moveTo(-1, -92);
  g.lineTo(43, -17);
  g.moveTo(-1, -92);
  g.lineTo(-36, -12);
  g.stroke();
  // pennant
  g.fillStyle = "#e0583f";
  g.beginPath();
  g.moveTo(-1, -92);
  g.lineTo(-13, -90 + Math.sin(t * 7) * 1.4);
  g.lineTo(-1, -87);
  g.closePath();
  g.fill();
  // cabin
  g.fillStyle = "#cfc1a6";
  g.beginPath();
  g.roundRect(-18, -22, 22, 11, 2);
  g.fill();
  g.fillStyle = "#26364d";
  g.fillRect(-14, -19, 5, 3);
  g.fillRect(-7, -19, 5, 3);
  // hull
  hullPath(g);
  const hg = g.createLinearGradient(0, -16, 0, 11);
  hg.addColorStop(0, "#2f5273");
  hg.addColorStop(1, "#0d1c2e");
  g.fillStyle = hg;
  g.fill();
  g.save();
  hullPath(g);
  g.clip();
  g.strokeStyle = "#e0583f";
  g.lineWidth = 2.6;
  g.beginPath();
  g.moveTo(-36, -3);
  g.quadraticCurveTo(0, 0, 43, -8);
  g.stroke();
  g.restore();
  g.strokeStyle = "#f2e8d2";
  g.lineWidth = 1.7;
  g.beginPath();
  g.moveTo(-36, -11);
  g.quadraticCurveTo(0, -8, 43, -16);
  g.stroke();
  if (lit > 0) {
    hullPath(g);
    g.strokeStyle = `rgba(255,236,170,${0.95 * lit})`;
    g.lineWidth = 1.6;
    g.stroke();
    g.fillStyle = `rgba(255,226,160,${0.28 * lit})`;
    g.fill();
  }
}

function drawBoat(g: Ctx, sim: Sim, lit: number): void {
  const b = sim.boat;
  const sc = boatScale(b.y);
  const bob = Math.sin(sim.t * 2.1) * 1.3 * sc;
  const sx = b.facing * (0.6 + 0.4 * Math.abs(Math.cos(b.heading))) * sc;
  // soft shadow on the water
  g.fillStyle = "rgba(4,10,18,0.4)";
  g.beginPath();
  g.ellipse(b.x, b.y + 5 * sc, 40 * sc * Math.abs(b.facing), 4.5 * sc, 0, 0, TAU);
  g.fill();
  // reflection
  g.save();
  g.translate(b.x, b.y + bob + 2 * sc);
  g.rotate(-b.heel);
  g.scale(sx, -sc * 0.5);
  g.globalAlpha = 0.2;
  boatBody(g, sim.t, 0);
  g.restore();
  // boat
  g.save();
  g.translate(b.x, b.y + bob);
  if (lit > 0) {
    g.globalCompositeOperation = "lighter";
    const rg = g.createRadialGradient(0, -44 * sc, 0, 0, -44 * sc, 100 * sc);
    rg.addColorStop(0, `rgba(255,224,150,${0.32 * lit})`);
    rg.addColorStop(1, "rgba(255,200,120,0)");
    g.fillStyle = rg;
    g.fillRect(-110 * sc, -150 * sc, 220 * sc, 190 * sc);
    g.globalCompositeOperation = "source-over";
  }
  g.rotate(b.heel);
  g.scale(sx, sc);
  boatBody(g, sim.t, lit);
  g.restore();
  // waterline foam
  g.fillStyle = "rgba(246,244,236,0.5)";
  g.beginPath();
  g.ellipse(b.x + Math.cos(b.heading) * 6 * sc, b.y + 4 * sc, 40 * sc * Math.abs(sx / sc), 2.8 * sc, 0, 0, TAU);
  g.fill();
  // bow wave
  if (b.speed > 8) {
    const bx = b.x + Math.cos(b.heading) * 42 * sc;
    const by = b.y + Math.sin(b.heading) * 42 * sc * 0.55 + 3 * sc;
    g.fillStyle = `rgba(250,248,240,${0.55 * Math.min(1, b.speed / 40)})`;
    g.beginPath();
    g.ellipse(bx, by, 9 * sc, 2.6 * sc, 0, 0, TAU);
    g.fill();
  }
}

function drawGull(g: Ctx, x: number, y: number, size: number, flapPhase: number): void {
  const flap = Math.sin(flapPhase);
  const lift = flap * size * 0.55;
  g.strokeStyle = "#141b29";
  g.lineWidth = 1.9;
  g.lineCap = "round";
  g.lineJoin = "round";
  g.beginPath();
  g.moveTo(x - size, y - lift);
  g.quadraticCurveTo(x - size * 0.45, y - lift * 1.5 - size * 0.35, x, y);
  g.quadraticCurveTo(x + size * 0.45, y - lift * 1.5 - size * 0.35, x + size, y - lift);
  g.stroke();
  g.fillStyle = "#141b29";
  g.beginPath();
  g.ellipse(x, y + 0.5, 2.2, 1.5, 0, 0, TAU);
  g.fill();
}

function drawBuoy(g: Ctx, x: number, y: number, t: number, phase: number, a: number): void {
  const bob = Math.sin(t * 1.6 + phase) * 1.2;
  const yy = y + bob;
  g.fillStyle = "rgba(4,10,18,0.35)";
  g.beginPath();
  g.ellipse(x, y + 5, 8, 1.8, 0, 0, TAU);
  g.fill();
  const bg = g.createLinearGradient(x - 4, 0, x + 4, 0);
  bg.addColorStop(0, "#f0724f");
  bg.addColorStop(1, "#8e2a2c");
  g.fillStyle = bg;
  g.beginPath();
  g.ellipse(x, yy, 4.2, 6, 0, 0, TAU);
  g.fill();
  g.fillStyle = "#efe4cf";
  g.fillRect(x - 3.6, yy - 1, 7.2, 2);
  g.fillStyle = "#1f2536";
  g.fillRect(x - 0.6, yy - 12, 1.2, 7);
  const blink = 0.35 + 0.65 * Math.max(0, Math.sin(t * 3.1 + phase));
  g.fillStyle = `rgba(255,98,66,${blink})`;
  g.beginPath();
  g.arc(x, yy - 12.5, 1.9, 0, TAU);
  g.fill();
  const lg = g.createRadialGradient(x, yy - 12.5, 0, x, yy - 12.5, 14);
  lg.addColorStop(0, `rgba(255,98,66,${0.5 * blink})`);
  lg.addColorStop(1, "rgba(255,98,66,0)");
  g.fillStyle = lg;
  g.fillRect(x - 14, yy - 26, 28, 28);
  // lit by the beam
  if (a > 0) {
    g.fillStyle = `rgba(255,240,190,${0.5 * a})`;
    g.beginPath();
    g.ellipse(x, yy, 4.2, 6, 0, 0, TAU);
    g.fill();
  }
}

// ---------- HUD & overlay ----------
function drawHud(g: Ctx, sim: Sim): void {
  g.save();
  g.fillStyle = "rgba(5,14,24,0.58)";
  g.strokeStyle = "rgba(255,200,140,0.32)";
  g.lineWidth = 1;
  g.beginPath();
  g.roundRect(16.5, 14.5, 196, 70, 10);
  g.fill();
  g.stroke();
  g.font = "600 12px ui-monospace, Menlo, Consolas, monospace";
  g.textBaseline = "alphabetic";
  g.fillStyle = "#f2b184";
  g.fillText("WIND", 30, 38);
  g.fillText("SPEED", 30, 60);
  g.font = "700 15px ui-monospace, Menlo, Consolas, monospace";
  g.fillStyle = "#fff0d8";
  g.fillText(`${WIND_KN} kn`, 92, 38);
  g.fillText(`${(sim.boat.speed / 5).toFixed(1)} kn`, 92, 60);
  // wind arrow
  g.strokeStyle = "#ffd29a";
  g.lineWidth = 1.6;
  g.beginPath();
  g.moveTo(160, 33);
  g.lineTo(190, 33);
  g.moveTo(184, 28);
  g.lineTo(190, 33);
  g.lineTo(184, 38);
  g.stroke();
  // speed bar
  g.fillStyle = "rgba(255,255,255,0.14)";
  g.fillRect(30, 70, 168, 4);
  const sg = g.createLinearGradient(30, 0, 198, 0);
  sg.addColorStop(0, "#ffd08a");
  sg.addColorStop(1, "#ff8a5c");
  g.fillStyle = sg;
  g.fillRect(30, 70, (168 * sim.boat.speed) / MAX_SPEED, 4);
  // hint
  g.font = "600 12px ui-monospace, Menlo, Consolas, monospace";
  const hint = "←  →  steer      Esc  pause";
  const tw = g.measureText(hint).width;
  g.fillStyle = "rgba(5,14,24,0.55)";
  g.beginPath();
  g.roundRect(W / 2 - tw / 2 - 14, 510, tw + 28, 24, 12);
  g.fill();
  g.fillStyle = "#f1d6b4";
  g.textAlign = "center";
  g.fillText(hint, W / 2, 526);
  g.restore();
}

function drawPaused(g: Ctx): void {
  g.save();
  g.fillStyle = "rgba(4,10,18,0.58)";
  g.fillRect(0, 0, W, H);
  g.textAlign = "center";
  g.textBaseline = "middle";
  g.fillStyle = "#fff1d9";
  g.font = "700 64px ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif";
  g.fillText("Paused", W / 2, H / 2 - 8);
  g.fillStyle = "#ffb878";
  g.fillRect(W / 2 - 40, H / 2 + 34, 80, 2);
  g.fillStyle = "#e9cfae";
  g.font = "600 14px ui-monospace, Menlo, Consolas, monospace";
  g.fillText("Esc to resume", W / 2, H / 2 + 58);
  g.restore();
}

// ---------- frame ----------
export function render(g: Ctx, sim: Sim): void {
  init();
  const t = sim.t;
  const a = sim.beamAngle();
  const fac = 0.5 + 0.5 * Math.sin(a);
  g.globalAlpha = 1;
  g.globalCompositeOperation = "source-over";

  g.drawImage(skyBg!, 0, 0, W, HORIZON + 1, 0, 0, W, HORIZON + 1);
  drawStars(g, sim);
  g.drawImage(skyFg!, 0, 0, W, HORIZON + 1, 0, 0, W, HORIZON + 1);
  drawSkyBeam(g, a, fac);

  // water base
  if (!waterBg) {
    const [wc, wx] = mkCanvas();
    const wg = wx.createLinearGradient(0, HORIZON, 0, H);
    wg.addColorStop(0, "#e49066");
    wg.addColorStop(0.06, "#a77682");
    wg.addColorStop(0.2, "#4a6580");
    wg.addColorStop(0.5, "#24506a");
    wg.addColorStop(1, "#0f3042");
    wx.fillStyle = wg;
    wx.fillRect(0, HORIZON, W, H - HORIZON);
    waterBg = wc;
  }
  g.drawImage(waterBg, 0, HORIZON, W, H - HORIZON, 0, HORIZON, W, H - HORIZON);

  // moving sheen across the water so the sky glow and the ridges meet
  const b = sim.boat;
  const behind = RIDGES.filter((r) => r.base <= b.y + 8);
  const front = RIDGES.filter((r) => r.base > b.y + 8);
  for (const r of behind) drawRidge(g, r, t);

  // warm sky glow lying on the water around the sun
  g.save();
  g.globalCompositeOperation = "lighter";
  g.translate(SUN_X, HORIZON);
  g.scale(1.7, 0.75);
  const wglow = g.createRadialGradient(0, 0, 0, 0, 0, 230);
  wglow.addColorStop(0, "rgba(255,170,100,0.34)");
  wglow.addColorStop(1, "rgba(255,150,90,0)");
  g.fillStyle = wglow;
  g.fillRect(-400, 0, 800, 240);
  g.restore();
  sunColumn(g, t);
  lighthouseColumn(g, t, fac);
  beamOnWater(g, a, t);
  g.drawImage(harborFg!, 540, 60, 420, 240, 540, 60, 420, 240);

  for (const bu of sim.buoys) {
    const ba = Math.atan2((bu.y - LIGHT_BASE_Y) / GROUND_SQUASH, bu.x - LIGHT_X);
    const lit = Math.max(0, 1 - Math.abs(angDiff(a, ba < 0 ? ba + TAU : ba)) / 0.18);
    drawBuoy(g, bu.x, bu.y, t, bu.phase, lit);
  }

  drawWake(g, sim);

  // boat lit by the passing beam
  const az = Math.atan2((b.y - LIGHT_BASE_Y) / GROUND_SQUASH, b.x - LIGHT_X);
  const d = Math.abs(angDiff(a, az < 0 ? az + TAU : az));
  const lit = Math.pow(Math.max(0, 1 - d / 0.2), 1.3);
  drawBoat(g, sim, lit);

  for (const r of front) drawRidge(g, r, t);

  // lantern glow (always on top of the tower)
  g.save();
  g.globalCompositeOperation = "lighter";
  const lg = g.createRadialGradient(LIGHT_X, LANTERN_Y, 0, LIGHT_X, LANTERN_Y, 80);
  lg.addColorStop(0, `rgba(255,244,200,${0.55 + 0.4 * fac})`);
  lg.addColorStop(0.2, `rgba(255,214,140,${0.3 + 0.3 * fac})`);
  lg.addColorStop(1, "rgba(255,190,110,0)");
  g.fillStyle = lg;
  g.fillRect(LIGHT_X - 80, LANTERN_Y - 80, 160, 160);
  g.restore();
  g.fillStyle = `rgba(255,${236 + Math.round(fac * 14)},${176 + Math.round(fac * 50)},1)`;
  g.fillRect(LIGHT_X - 7, 92, 14, 12);
  g.fillStyle = "rgba(34,39,56,0.9)";
  g.fillRect(LIGHT_X - 0.6, 92, 1.2, 12);

  // gulls
  sim.gulls.forEach((gu) => {
    const p = sim.gullPos(gu);
    drawGull(g, p.x, p.y, gu.size, TAU * gu.flap * t + gu.phase);
  });

  // vignette
  if (!vignette) {
    const [vc, vx] = mkCanvas();
    const vg = vx.createRadialGradient(W / 2, H * 0.52, 250, W / 2, H * 0.52, 620);
    vg.addColorStop(0, "rgba(2,6,12,0)");
    vg.addColorStop(1, "rgba(2,6,12,0.5)");
    vx.fillStyle = vg;
    vx.fillRect(0, 0, W, H);
    vignette = vc;
  }
  g.drawImage(vignette, 0, 0);

  drawHud(g, sim);
  if (sim.paused) drawPaused(g);
}

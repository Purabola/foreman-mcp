// Everything you see, drawn with the 2D canvas: GAME.md section 16 plus the
// menu, pause and game-over screens. No asset files, no web fonts.

import { DIFFICULTY_ORDER } from "./cpu.ts";
import type { Game, GameState, ReplayFrame } from "./engine.ts";
import { NET_HEIGHT, type LineCall, type Mode, type ShotKind, type Side } from "./physics.ts";

const W = 960;
const H = 540;
const PX_PER_M = 64;
const ORIGIN_X = 480;
const FLOOR_Y = 450;
const FIGURE_HEIGHT = 112;
const DOUBLE = 2.8; // 6.7 m of half court in px, used for line marks

const FONT = '"SF Pro Display", "Segoe UI", system-ui, -apple-system, Roboto, Helvetica, Arial, sans-serif';

const COLORS = {
  skyTop: "#08111d",
  skyBottom: "#132c44",
  glow: "rgba(86, 160, 220, 0.22)",
  crowdDark: "#0c1a29",
  crowd: ["#1a2c40", "#20374f", "#16283b", "#25405a"],
  court: "#1d6a5b",
  courtDeep: "#12503f",
  apron: "#0a1d1a",
  line: "#e8f2ef",
  netTape: "#f4f8fa",
  netMesh: "rgba(222, 236, 244, 0.30)",
  post: "#c8d5de",
  playerKit: "#3f7bfa",
  playerKitDark: "#1f4bb0",
  cpuKit: "#ee4a53",
  cpuKitDark: "#a3242c",
  skin: "#f2c9a3",
  hair: "#20160f",
  shuttle: "#f8f4eb",
  cork: "#e05a41",
  panel: "rgba(7, 15, 25, 0.88)",
  panelEdge: "rgba(255, 255, 255, 0.14)",
  text: "#eef4f8",
  muted: "#8aa0b4",
  gold: "#ffd166",
  in: "#6ee7a8",
  out: "#ffb163",
  net: "#ff7a7a",
};

function screenX(x: number): number {
  return ORIGIN_X + x * PX_PER_M;
}

function screenY(y: number): number {
  return FLOOR_Y - y * PX_PER_M;
}

function clamp01(value: number): number {
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

interface Flash {
  x: number;
  y: number;
  at: number;
  kind: ShotKind | LineCall;
}

interface TrailPoint {
  x: number;
  y: number;
  at: number;
}

export class Renderer {
  private ctx: CanvasRenderingContext2D;
  private game: Game;
  private trail: TrailPoint[] = [];
  private flashes: Flash[] = [];
  private swingAt: Record<Side, number> = { player: -1000, cpu: -1000 };
  private cheerAt = -1000;

  constructor(canvas: HTMLCanvasElement, game: Game) {
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Shuttle needs a 2D canvas context");
    this.ctx = ctx;
    this.game = game;
  }

  // Hooks the engine calls so the art can react to what happened.
  onHit(x: number, y: number, kind: ShotKind, side: Side): void {
    const now = performance.now();
    this.flashes.push({ x, y, at: now, kind });
    this.swingAt[side] = now;
  }

  onServe(side: Side): void {
    this.swingAt[side] = performance.now();
  }

  onCall(call: LineCall, x: number, y: number): void {
    const now = performance.now();
    this.flashes.push({ x, y, at: now, kind: call });
    this.cheerAt = now;
  }

  draw(now: number = performance.now()): void {
    const state = this.game.state();
    const replay = this.replayFrame(state);
    const shuttle = replay ? { x: replay.x, y: replay.y, vx: 0, vy: 0, inPlay: false } : state.shuttle;
    this.updateTrail(now, shuttle, state.replay.active);

    this.drawBackdrop(now);
    this.drawCourt(state.mode);
    this.drawNet();
    this.drawFigures(state, replay, now);
    if (!state.replay.active) this.drawTrail(now);
    this.drawShuttle(shuttle.x, shuttle.y, shuttle.vx, shuttle.vy, shuttle.inPlay || state.replay.active);
    this.drawFlashes(now);
    this.drawScoreboard(state);
    if (state.replay.active) this.drawReplayBanner(state);
    if (state.screen === "playing" && state.phase === "point" && !state.replay.active) this.drawCallLabel(state);
    if (state.screen === "menu") this.drawMenu(state);
    if (state.screen === "paused") this.drawPaused();
    if (state.screen === "over") this.drawOver(state);
  }

  private replayFrame(state: GameState): ReplayFrame | null {
    if (!state.replay.active) return null;
    const frames = this.game.frames;
    if (frames.length === 0) return null;
    return frames[Math.min(state.replay.frame, frames.length - 1)];
  }

  private updateTrail(now: number, shuttle: { x: number; y: number; inPlay: boolean }, replaying: boolean): void {
    if (shuttle.inPlay && !replaying) this.trail.push({ x: shuttle.x, y: shuttle.y, at: now });
    while (this.trail.length > 0 && now - this.trail[0].at > 300) this.trail.shift();
    if (this.trail.length > 60) this.trail.splice(0, this.trail.length - 60);
  }

  // ---- scenery -----------------------------------------------------------

  private drawBackdrop(now: number): void {
    const ctx = this.ctx;
    const sky = ctx.createLinearGradient(0, 0, 0, FLOOR_Y);
    sky.addColorStop(0, COLORS.skyTop);
    sky.addColorStop(1, COLORS.skyBottom);
    ctx.fillStyle = sky;
    ctx.fillRect(0, 0, W, H);

    const glow = ctx.createRadialGradient(ORIGIN_X, FLOOR_Y - 150, 40, ORIGIN_X, FLOOR_Y - 150, 520);
    glow.addColorStop(0, COLORS.glow);
    glow.addColorStop(1, "rgba(8, 17, 29, 0)");
    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, W, FLOOR_Y);

    this.drawCrowd(now);
    this.drawWalls();

    const vignette = ctx.createRadialGradient(ORIGIN_X, H * 0.45, 220, ORIGIN_X, H * 0.45, 720);
    vignette.addColorStop(0, "rgba(0, 0, 0, 0)");
    vignette.addColorStop(1, "rgba(0, 0, 0, 0.55)");
    ctx.fillStyle = vignette;
    ctx.fillRect(0, 0, W, FLOOR_Y);
  }

  // Two dim arena banners and the back wall, so the air above the court is not
  // a flat gradient.
  private drawWalls(): void {
    const ctx = this.ctx;
    ctx.fillStyle = "rgba(14, 30, 46, 0.85)";
    ctx.beginPath();
    ctx.roundRect(126, 206, 132, 240, 8);
    ctx.fill();
    ctx.beginPath();
    ctx.roundRect(W - 258, 206, 132, 240, 8);
    ctx.fill();
    ctx.fillStyle = "rgba(70, 130, 180, 0.10)";
    for (const [bx, by] of [[126, 206], [W - 258, 206]] as const) {
      ctx.fillRect(bx + 8, by + 8, 116, 4);
    }
    ctx.fillStyle = "rgba(4, 9, 16, 0.72)";
    ctx.fillRect(0, 0, W, 42);
    ctx.fillStyle = "rgba(120, 160, 190, 0.10)";
    ctx.fillRect(0, 41, W, 2);
  }

  private drawCrowd(now: number): void {
    const ctx = this.ctx;
    const cheering = now - this.cheerAt < 1400;
    for (let row = 0; row < 4; row++) {
      const baseY = 158 - row * 25;
      for (let x = 12 + (row % 2) * 10; x < W; x += 21) {
        const seed = (x * 13 + row * 31) % 7;
        const bounce = cheering ? Math.sin(now / 70 + x * 0.06 + row * 1.7) * (3 + seed * 0.4) : 0;
        const color = COLORS.crowd[(row + Math.floor(x / 21)) % COLORS.crowd.length];
        const head = 4.6 + (seed % 3) * 0.5;
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.arc(x, baseY + bounce, head, 0, Math.PI * 2);
        ctx.fill();
        ctx.beginPath();
        ctx.ellipse(x, baseY + bounce + 10, 8.2, 7.4, 0, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    // The rail in front of the stand keeps the crowd reading as background.
    ctx.fillStyle = COLORS.crowdDark;
    ctx.fillRect(0, 170, W, 22);
    ctx.fillStyle = "rgba(150, 190, 220, 0.10)";
    ctx.fillRect(0, 170, W, 2);
    ctx.fillStyle = "rgba(4, 9, 16, 0.45)";
    ctx.fillRect(0, 166, W, 6);
  }

  private drawCourt(mode: Mode): void {
    const ctx = this.ctx;
    // The apron around the court: dark boards with a faint shine.
    const apron = ctx.createLinearGradient(0, FLOOR_Y, 0, H);
    apron.addColorStop(0, COLORS.apron);
    apron.addColorStop(1, "#050c0b");
    ctx.fillStyle = apron;
    ctx.fillRect(0, FLOOR_Y, W, H - FLOOR_Y);
    ctx.strokeStyle = "rgba(210, 230, 235, 0.05)";
    ctx.lineWidth = 1;
    for (let x = 24; x < W; x += 48) {
      ctx.beginPath();
      ctx.moveTo(x, FLOOR_Y + 46);
      ctx.lineTo(x - 10, H);
      ctx.stroke();
    }

    const left = screenX(-6.7) - 8;
    const right = screenX(6.7) + 8;
    const surface = ctx.createLinearGradient(0, FLOOR_Y, 0, FLOOR_Y + 44);
    surface.addColorStop(0, COLORS.court);
    surface.addColorStop(1, COLORS.courtDeep);
    ctx.fillStyle = surface;
    ctx.fillRect(left, FLOOR_Y, right - left, 44);

    // A soft light pool on the court.
    const pool = ctx.createRadialGradient(ORIGIN_X, FLOOR_Y + 14, 20, ORIGIN_X, FLOOR_Y + 14, 420);
    pool.addColorStop(0, "rgba(255, 255, 255, 0.09)");
    pool.addColorStop(1, "rgba(255, 255, 255, 0)");
    ctx.fillStyle = pool;
    ctx.fillRect(left, FLOOR_Y, right - left, 44);

    ctx.strokeStyle = "rgba(255, 255, 255, 0.24)";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(left, FLOOR_Y + 0.5);
    ctx.lineTo(right, FLOOR_Y + 0.5);
    ctx.moveTo(left, FLOOR_Y + 43.5);
    ctx.lineTo(right, FLOOR_Y + 43.5);
    ctx.stroke();

    const lines: number[] = [-6.7, -1.98, 1.98, 6.7];
    if (mode === "doubles") lines.push(-5.94, 5.94);
    ctx.lineCap = "round";
    for (const line of lines) {
      const x = screenX(line);
      const back = Math.abs(Math.abs(line) - 6.7) < 1e-9;
      ctx.strokeStyle = back ? COLORS.line : "rgba(232, 242, 239, 0.72)";
      ctx.lineWidth = back ? 4 : 3;
      ctx.beginPath();
      ctx.moveTo(x, FLOOR_Y + 3);
      ctx.lineTo(x, FLOOR_Y + (back ? 38 : 26));
      ctx.stroke();
      ctx.strokeStyle = back ? "rgba(232, 242, 239, 0.16)" : "rgba(232, 242, 239, 0.10)";
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.moveTo(x, FLOOR_Y + 44);
      ctx.lineTo(x, FLOOR_Y + 58);
      ctx.stroke();
    }

    // A soft shadow so the figures sit on the floor.
    const shadow = ctx.createLinearGradient(0, FLOOR_Y - 4, 0, FLOOR_Y + 10);
    shadow.addColorStop(0, "rgba(0, 0, 0, 0.30)");
    shadow.addColorStop(1, "rgba(0, 0, 0, 0)");
    ctx.fillStyle = shadow;
    ctx.fillRect(left, FLOOR_Y - 4, right - left, 14);
  }

  private drawNet(): void {
    const ctx = this.ctx;
    const x = screenX(0);
    const top = screenY(NET_HEIGHT);
    const bottom = FLOOR_Y;

    const body = ctx.createLinearGradient(x - 8, 0, x + 8, 0);
    body.addColorStop(0, "rgba(226, 238, 244, 0.08)");
    body.addColorStop(0.5, "rgba(226, 238, 244, 0.30)");
    body.addColorStop(1, "rgba(226, 238, 244, 0.08)");
    ctx.fillStyle = body;
    ctx.fillRect(x - 8, top, 16, bottom - top);

    ctx.strokeStyle = COLORS.netMesh;
    ctx.lineWidth = 1;
    for (let y = top + 10; y < bottom; y += 12) {
      ctx.beginPath();
      ctx.moveTo(x - 8, y);
      ctx.lineTo(x + 8, y);
      ctx.stroke();
    }
    for (const dx of [-5, 0, 5]) {
      ctx.beginPath();
      ctx.moveTo(x + dx, top + 4);
      ctx.lineTo(x + dx, bottom);
      ctx.stroke();
    }

    // The two posts that hold the net, then the tape and the base plate.
    ctx.strokeStyle = "rgba(200, 213, 222, 0.55)";
    ctx.lineWidth = 2;
    for (const dx of [-8, 8]) {
      ctx.beginPath();
      ctx.moveTo(x + dx, top - 6);
      ctx.lineTo(x + dx, bottom);
      ctx.stroke();
    }

    ctx.fillStyle = COLORS.netTape;
    ctx.fillRect(x - 10, top - 5, 20, 7);
    ctx.fillStyle = "rgba(0, 0, 0, 0.25)";
    ctx.fillRect(x - 10, top + 2, 20, 2);
    ctx.fillStyle = COLORS.post;
    ctx.beginPath();
    ctx.roundRect(x - 13, bottom - 5, 26, 7, 3);
    ctx.fill();
    ctx.fillStyle = "rgba(0, 0, 0, 0.35)";
    ctx.fillRect(x - 13, bottom - 1, 26, 2);
  }

  // ---- figures -----------------------------------------------------------

  private drawFigures(state: GameState, replay: ReplayFrame | null, now: number): void {
    const playerX = replay ? replay.player : state.player.x;
    const cpuX = replay ? replay.cpu : state.cpu.x;
    if (state.mode === "doubles") {
      const partnerX = replay ? replay.partner : state.partner.x;
      const cpuPartnerX = replay ? replay.cpuPartner : state.cpuPartner.x;
      this.drawFigure(partnerX, "player", now, 0.88, true);
      this.drawFigure(cpuPartnerX, "cpu", now, 0.88, true);
    }
    this.drawFigure(playerX, "player", now, 1, false);
    this.drawFigure(cpuX, "cpu", now, 1, false);
  }

  private drawFigure(sideX: number, side: Side, now: number, scale: number, partner: boolean): void {
    const ctx = this.ctx;
    const x = screenX(sideX);
    const height = FIGURE_HEIGHT * scale;
    const feet = FLOOR_Y + 2;
    const facing = side === "player" ? 1 : -1;
    // A partner wears a lighter kit and a headband, so the two figures of a
    // side stay readable when they stand close together.
    const kit = side === "player" ? (partner ? "#5b93ff" : COLORS.playerKit) : partner ? "#ff6f75" : COLORS.cpuKit;
    const kitDark = side === "player" ? (partner ? "#356fd6" : COLORS.playerKitDark) : partner ? "#c03a41" : COLORS.cpuKitDark;
    const headY = feet - height + 12;
    const shoulderY = feet - height * 0.74;
    const hipY = feet - height * 0.42;

    ctx.save();
    ctx.globalAlpha = scale < 1 ? 0.85 : 1;

    // contact shadow
    ctx.fillStyle = "rgba(0, 0, 0, 0.28)";
    ctx.beginPath();
    ctx.ellipse(x, feet + 2, 18 * scale, 5, 0, 0, Math.PI * 2);
    ctx.fill();

    // legs
    ctx.strokeStyle = kitDark;
    ctx.lineWidth = 8 * scale;
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.moveTo(x - facing * 3, hipY);
    ctx.lineTo(x - facing * 9 - facing * 2, feet - 2);
    ctx.moveTo(x + facing * 4, hipY);
    ctx.lineTo(x + facing * 12, feet - 2);
    ctx.stroke();
    // shoes
    ctx.strokeStyle = "#f3f6f8";
    ctx.lineWidth = 5 * scale;
    ctx.beginPath();
    ctx.moveTo(x - facing * 12, feet - 2);
    ctx.lineTo(x - facing * 14, feet);
    ctx.moveTo(x + facing * 12, feet - 2);
    ctx.lineTo(x + facing * 15, feet);
    ctx.stroke();

    // torso
    ctx.fillStyle = kit;
    ctx.beginPath();
    const torsoW = 22 * scale;
    const torsoH = shoulderY - hipY + 10 * scale;
    ctx.roundRect(x - torsoW / 2, shoulderY, torsoW, torsoH, 7 * scale);
    ctx.fill();
    ctx.fillStyle = "rgba(255, 255, 255, 0.18)";
    ctx.fillRect(x - torsoW / 2 + 3, shoulderY + 5, 3, torsoH - 12);

    // head
    ctx.fillStyle = COLORS.skin;
    ctx.beginPath();
    ctx.arc(x + facing * 2, headY, 10 * scale, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = COLORS.hair;
    ctx.beginPath();
    ctx.arc(x + facing * 2, headY - 2, 10 * scale, Math.PI * 0.95, Math.PI * 2.05);
    ctx.fill();
    if (partner) {
      ctx.fillStyle = "#f2f6f9";
      ctx.fillRect(x + facing * 2 - 9 * scale, headY - 3 * scale, 18 * scale, 3 * scale);
    }

    // racket arm: idle points up and back, the swing sweeps forward
    const swungAt = this.swingAt[side];
    const age = now - swungAt;
    const swing = age >= 0 && age < 420 ? 1 - Math.pow(1 - clamp01(age / 200), 2) : 0;
    const baseAngle = -Math.PI * (0.92 - 0.78 * swing);
    const angle = side === "player" ? baseAngle : Math.PI - baseAngle;
    const shoulderX = x + facing * 6;
    const armLength = 30 * scale;
    const handX = shoulderX + Math.cos(angle) * armLength;
    const handY = shoulderY + 6 + Math.sin(angle) * armLength;

    ctx.strokeStyle = kitDark;
    ctx.lineWidth = 6 * scale;
    ctx.beginPath();
    ctx.moveTo(shoulderX, shoulderY + 4);
    ctx.lineTo(handX, handY);
    ctx.stroke();
    // the other arm balances
    ctx.beginPath();
    ctx.moveTo(shoulderX - facing * 2, shoulderY + 6);
    ctx.lineTo(shoulderX - facing * 18, shoulderY + 26);
    ctx.stroke();

    // racket: shaft and an oval head
    const shaft = 16 * scale;
    const headCX = handX + Math.cos(angle) * (shaft + 9 * scale);
    const headCY = handY + Math.sin(angle) * (shaft + 9 * scale);
    ctx.strokeStyle = "#dfe7ec";
    ctx.lineWidth = 3 * scale;
    ctx.beginPath();
    ctx.moveTo(handX, handY);
    ctx.lineTo(headCX - Math.cos(angle) * 9 * scale, headCY - Math.sin(angle) * 9 * scale);
    ctx.stroke();
    ctx.save();
    ctx.translate(headCX, headCY);
    ctx.rotate(angle);
    ctx.strokeStyle = "#ffffff";
    ctx.lineWidth = 2.4 * scale;
    ctx.beginPath();
    ctx.ellipse(0, 0, 12 * scale, 9 * scale, 0, 0, Math.PI * 2);
    ctx.stroke();
    ctx.strokeStyle = "rgba(255, 255, 255, 0.45)";
    ctx.lineWidth = 1;
    for (let i = -1; i <= 1; i++) {
      ctx.beginPath();
      ctx.moveTo(i * 5 * scale, -8 * scale);
      ctx.lineTo(i * 5 * scale, 8 * scale);
      ctx.moveTo(-10 * scale, i * 4 * scale);
      ctx.lineTo(10 * scale, i * 4 * scale);
      ctx.stroke();
    }
    ctx.restore();
    ctx.restore();
  }

  // ---- shuttle -----------------------------------------------------------

  private drawTrail(now: number): void {
    const ctx = this.ctx;
    if (this.trail.length < 2) return;
    for (let i = 1; i < this.trail.length; i++) {
      const a = this.trail[i - 1];
      const b = this.trail[i];
      const life = 1 - clamp01((now - b.at) / 300);
      if (life <= 0) continue;
      ctx.strokeStyle = `rgba(248, 244, 235, ${0.35 * life})`;
      ctx.lineWidth = 1 + 2.4 * life;
      ctx.beginPath();
      ctx.moveTo(screenX(a.x), screenY(a.y));
      ctx.lineTo(screenX(b.x), screenY(b.y));
      ctx.stroke();
    }
  }

  private drawShuttle(x: number, y: number, vx: number, vy: number, flying: boolean): void {
    const ctx = this.ctx;
    const sx = screenX(x);
    const sy = screenY(y);
    const moving = flying && (Math.abs(vx) > 0.01 || Math.abs(vy) > 0.01);
    const angle = moving ? Math.atan2(-vy, vx) : -0.55;
    ctx.save();
    ctx.translate(sx, sy);
    ctx.rotate(angle);
    ctx.fillStyle = COLORS.shuttle;
    ctx.beginPath();
    ctx.moveTo(5, 0);
    ctx.lineTo(-10, -6.5);
    ctx.lineTo(-10, 6.5);
    ctx.closePath();
    ctx.fill();
    ctx.strokeStyle = "rgba(200, 210, 215, 0.8)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(1, 0);
    ctx.lineTo(-9, -5);
    ctx.moveTo(1, 0);
    ctx.lineTo(-9, 5);
    ctx.stroke();
    ctx.fillStyle = COLORS.cork;
    ctx.beginPath();
    ctx.arc(6, 0, 4.2, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "rgba(255, 255, 255, 0.6)";
    ctx.beginPath();
    ctx.arc(7, -1.2, 1.4, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  private drawFlashes(now: number): void {
    const ctx = this.ctx;
    for (let i = this.flashes.length - 1; i >= 0; i--) {
      const flash = this.flashes[i];
      const age = now - flash.at;
      if (age > 320) {
        this.flashes.splice(i, 1);
        continue;
      }
      // clamp01 also guards a flash recorded after `now` (a long frame).
      const life = clamp01(1 - age / 320);
      const color = this.flashColor(flash.kind);
      ctx.strokeStyle = `rgba(${color}, ${0.8 * life})`;
      ctx.lineWidth = 2 + 2 * life;
      ctx.beginPath();
      ctx.arc(screenX(flash.x), screenY(flash.y), 6 + 26 * (1 - life), 0, Math.PI * 2);
      ctx.stroke();
      if (age < 120) {
        ctx.fillStyle = `rgba(${color}, ${0.5 * life})`;
        ctx.beginPath();
        ctx.arc(screenX(flash.x), screenY(flash.y), 4, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  private flashColor(kind: ShotKind | LineCall): string {
    if (kind === "in") return "110, 231, 168";
    if (kind === "out" || kind === "short") return "255, 177, 99";
    if (kind === "net") return "255, 122, 122";
    if (kind === "smash") return "255, 209, 102";
    return "238, 244, 248";
  }

  private drawCallLabel(state: GameState): void {
    const call = state.lastCall;
    if (!call) return;
    const ctx = this.ctx;
    const text = call.call.toUpperCase();
    const color = call.call === "in" ? COLORS.in : call.call === "net" ? COLORS.net : COLORS.out;
    const x = screenX(call.x);
    const y = screenY(state.shuttle.y) - 46;
    ctx.font = `800 22px ${FONT}`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillStyle = "rgba(0, 0, 0, 0.45)";
    ctx.fillText(text, x + 1, y + 2);
    ctx.fillStyle = color;
    ctx.fillText(text, x, y);
  }

  private drawReplayBanner(state: GameState): void {
    const ctx = this.ctx;
    const x = W / 2;
    const y = 120;
    ctx.font = `800 20px ${FONT}`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillStyle = "rgba(7, 15, 25, 0.8)";
    ctx.beginPath();
    ctx.roundRect(x - 92, y - 20, 184, 40, 10);
    ctx.fill();
    ctx.fillStyle = COLORS.gold;
    ctx.fillText(`REPLAY  x0.5  ${state.replay.frame}/${state.replay.frames}`, x, y + 1);
  }

  // ---- score board -------------------------------------------------------

  private drawScoreboard(state: GameState): void {
    const ctx = this.ctx;
    const width = 400;
    const height = 74;
    const x = (W - width) / 2;
    const y = 12;
    ctx.fillStyle = COLORS.panel;
    ctx.strokeStyle = COLORS.panelEdge;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect(x, y, width, height, 14);
    ctx.fill();
    ctx.stroke();

    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    ctx.font = `700 11px ${FONT}`;
    ctx.fillStyle = COLORS.muted;
    ctx.fillText("PLAYER", x + 22, y + 18);
    ctx.textAlign = "right";
    ctx.fillText("CPU", x + width - 22, y + 18);

    ctx.font = `800 30px ${FONT}`;
    ctx.fillStyle = COLORS.text;
    ctx.textAlign = "left";
    ctx.fillText(String(state.score.player), x + 22, y + 40);
    ctx.textAlign = "right";
    ctx.fillText(String(state.score.cpu), x + width - 22, y + 40);

    ctx.textAlign = "center";
    ctx.font = `700 13px ${FONT}`;
    ctx.fillStyle = COLORS.muted;
    ctx.fillText("–", x + width / 2, y + 40);

    // serve marker
    const servingPlayer = state.server === "player";
    const dotX = servingPlayer ? x + 78 : x + width - 78;
    ctx.fillStyle = COLORS.gold;
    ctx.beginPath();
    ctx.arc(dotX, y + 18, 3.4, 0, Math.PI * 2);
    ctx.fill();

    ctx.font = `700 10px ${FONT}`;
    ctx.fillStyle = COLORS.muted;
    ctx.textAlign = "center";
    const difficulty = state.difficulty.toUpperCase();
    const mode = state.mode.toUpperCase();
    ctx.fillText(
      `SERVE ${state.server.toUpperCase()} · ${state.serveSide.toUpperCase()}     ${difficulty} · ${mode}     RALLY ${state.rally}`,
      x + width / 2,
      y + 60,
    );
  }

  // ---- screens -----------------------------------------------------------

  private dim(alpha: number): void {
    const ctx = this.ctx;
    ctx.fillStyle = `rgba(4, 9, 16, ${alpha})`;
    ctx.fillRect(0, 0, W, H);
  }

  private overlayPanel(x: number, y: number, width: number, height: number): void {
    const ctx = this.ctx;
    const panel = ctx.createLinearGradient(0, y, 0, y + height);
    panel.addColorStop(0, "rgba(9, 18, 29, 0.90)");
    panel.addColorStop(1, "rgba(6, 12, 20, 0.86)");
    ctx.fillStyle = panel;
    ctx.strokeStyle = "rgba(255, 255, 255, 0.08)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect(x, y, width, height, 20);
    ctx.fill();
    ctx.stroke();
  }

  private drawMenu(state: GameState): void {
    const ctx = this.ctx;
    this.dim(0.55);
    this.overlayPanel(196, 96, 568, 408);
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";

    ctx.font = `800 60px ${FONT}`;
    ctx.fillStyle = COLORS.text;
    ctx.fillText("SHUTTLE", W / 2, 168);
    ctx.font = `700 13px ${FONT}`;
    ctx.fillStyle = COLORS.gold;
    ctx.fillText("ONE PLAYER  ·  RALLY TO 11  ·  WIN BY 2, CAP 15", W / 2, 208);

    const listY = 264;
    DIFFICULTY_ORDER.forEach((level, index) => {
      const selected = level === state.difficulty;
      const y = listY + index * 38;
      if (selected) {
        ctx.fillStyle = "rgba(255, 209, 102, 0.16)";
        ctx.beginPath();
        ctx.roundRect(W / 2 - 118, y - 17, 236, 34, 9);
        ctx.fill();
        ctx.strokeStyle = "rgba(255, 209, 102, 0.55)";
        ctx.lineWidth = 1;
        ctx.stroke();
      }
      ctx.font = `${selected ? 800 : 600} ${selected ? 20 : 17}px ${FONT}`;
      ctx.fillStyle = selected ? COLORS.gold : COLORS.muted;
      ctx.fillText(level.toUpperCase(), W / 2, y);
    });

    ctx.font = `700 13px ${FONT}`;
    ctx.fillStyle = COLORS.text;
    ctx.fillText(`MODE  ${state.mode.toUpperCase()}`, W / 2, 396);
    ctx.font = `600 12px ${FONT}`;
    ctx.fillStyle = COLORS.muted;
    ctx.fillText("↑ ↓ difficulty         ← → mode", W / 2, 420);

    ctx.fillStyle = "rgba(255, 209, 102, 0.16)";
    ctx.beginPath();
    ctx.roundRect(W / 2 - 132, 436, 264, 36, 10);
    ctx.fill();
    ctx.font = `800 14px ${FONT}`;
    ctx.fillStyle = COLORS.gold;
    ctx.fillText("PRESS ENTER TO PLAY", W / 2, 454);

    ctx.font = `600 11px ${FONT}`;
    ctx.fillStyle = COLORS.muted;
    ctx.fillText("← → move      Z clear      X drop      C smash      SPACE serve      ESC pause", W / 2, 486);
  }

  private drawPaused(): void {
    const ctx = this.ctx;
    this.dim(0.55);
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.font = `800 46px ${FONT}`;
    ctx.fillStyle = COLORS.text;
    ctx.fillText("PAUSED", W / 2, H / 2 - 12);
    ctx.font = `600 14px ${FONT}`;
    ctx.fillStyle = COLORS.muted;
    ctx.fillText("ESC TO RESUME", W / 2, H / 2 + 32);
  }

  private drawOver(state: GameState): void {
    const ctx = this.ctx;
    this.dim(0.5);
    this.overlayPanel(236, 118, 488, 306);
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    const playerWon = state.winner === "player";
    ctx.font = `800 54px ${FONT}`;
    ctx.fillStyle = playerWon ? COLORS.in : COLORS.net;
    ctx.fillText(playerWon ? "YOU WIN" : "CPU WINS", W / 2, 200);

    ctx.font = `800 40px ${FONT}`;
    ctx.fillStyle = COLORS.text;
    ctx.fillText(`${state.score.player} – ${state.score.cpu}`, W / 2, 262);

    ctx.font = `600 13px ${FONT}`;
    ctx.fillStyle = COLORS.muted;
    ctx.fillText(`${state.difficulty.toUpperCase()}  ·  ${state.mode.toUpperCase()}`, W / 2, 300);

    ctx.font = `800 14px ${FONT}`;
    ctx.fillStyle = COLORS.gold;
    ctx.fillText("PRESS ENTER FOR THE MENU", W / 2, 366);
    ctx.font = `600 12px ${FONT}`;
    ctx.fillStyle = COLORS.muted;
    ctx.fillText("R REPLAYS THE LAST RALLY", W / 2, 394);
  }
}


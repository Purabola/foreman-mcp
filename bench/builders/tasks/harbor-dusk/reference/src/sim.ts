// Simulation: pure state advanced in fixed 5 ms ticks. No drawing in here.

export const W = 960;
export const H = 540;
export const HORIZON = 227;
export const TICK_MS = 5;

export const BEAM_PERIOD = 8; // seconds per full turn
export const TURN_RATE = 0.9; // rad/s while an arrow is held
export const WIND_KN = 14;
export const MAX_SPEED = 70; // px/s, equals WIND_KN * 5
export const SPEED_TAU = 2; // s, time constant of speed build-up
export const DEPTH_SQUASH = 0.55; // vertical share of boat speed (ground foreshortening)
export const BOUNDS = { x0: 70, x1: 890, y0: 300, y1: 480 };

export const LIGHT_X = 806;
export const LIGHT_BASE_Y = 262; // ground point of the lighthouse for beam azimuth
export const GROUND_SQUASH = 0.25;

export const STAR_COUNT = 60;
export const STAR_FIRST = 0.3;
export const STAR_GAP = 0.1;
export const STAR_FADE = 1.5;

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface Star {
  x: number;
  y: number;
  r: number;
  start: number;
  warm: boolean;
  tw: number;
}
export interface GullDef {
  x0: number;
  baseY: number;
  vx: number;
  phase: number;
  bobPeriod: number;
  bobAmp: number;
  flap: number;
  size: number;
}
export interface Buoy {
  x: number;
  y: number;
  phase: number;
}
export interface Boat {
  x: number;
  y: number;
  heading: number;
  speed: number;
  heel: number;
  facing: number;
}
export interface WakePoint {
  x: number;
  y: number;
  t: number;
  h: number;
}

const TAU = Math.PI * 2;

export class Sim {
  ms = 0;
  t = 0;
  paused = false;
  boat!: Boat;
  stars: Star[] = [];
  gulls: GullDef[] = [];
  buoys: Buoy[] = [];
  wake: WakePoint[] = [];
  keys = new Set<string>();
  private acc = 0;
  private nextWake = 0;

  constructor(seed = 1) {
    this.seed(seed);
  }

  seed(n: number): void {
    const rnd = mulberry32(n * 2654435761 + 12345);
    this.ms = 0;
    this.t = 0;
    this.acc = 0;
    this.paused = false;
    this.keys.clear();
    this.wake = [];
    this.nextWake = 0;
    this.boat = { x: 300, y: 410, heading: 0, speed: 0, heel: 0, facing: 1 };
    this.stars = [];
    for (let i = 0; i < STAR_COUNT; i++) {
      this.stars.push({
        x: 10 + rnd() * (W - 20),
        y: 6 + Math.pow(rnd(), 1.25) * 138,
        r: 0.7 + rnd() * 1.0,
        start: STAR_FIRST + i * STAR_GAP,
        warm: rnd() < 0.35,
        tw: rnd() * TAU,
      });
    }
    this.gulls = [];
    for (let i = 0; i < 4; i++) {
      this.gulls.push({
        x0: 70 + rnd() * 780,
        baseY: 112 + rnd() * 96,
        vx: 8 + rnd() * 12,
        phase: rnd() * TAU,
        bobPeriod: 2.4 + rnd() * 1.2,
        bobAmp: 4 + rnd() * 3,
        flap: 1.5 + rnd() * 0.7,
        size: 8 + rnd() * 5,
      });
    }
    this.buoys = [
      { x: 150, y: 296, phase: rnd() * TAU },
      { x: 520, y: 293, phase: rnd() * TAU },
      { x: 700, y: 297, phase: rnd() * TAU },
    ];
  }

  /** Advance by ms of simulated time; ignored while paused. */
  step(ms: number): void {
    if (this.paused || !(ms > 0)) return;
    this.acc += ms;
    while (this.acc >= TICK_MS) {
      this.acc -= TICK_MS;
      this.tick(TICK_MS / 1000);
    }
  }

  private tick(dt: number): void {
    this.ms += TICK_MS;
    this.t = this.ms / 1000;
    const b = this.boat;
    const turn =
      (this.keys.has("ArrowRight") ? 1 : 0) - (this.keys.has("ArrowLeft") ? 1 : 0);
    b.heading = (((b.heading + turn * TURN_RATE * dt) % TAU) + TAU) % TAU;
    const cos = Math.cos(b.heading);
    const sin = Math.sin(b.heading);
    const sailFactor = 0.5 + 0.5 * cos;
    const target = MAX_SPEED * (0.4 + 0.6 * sailFactor);
    b.speed += (target - b.speed) * (1 - Math.exp(-dt / SPEED_TAU));
    if (b.speed > MAX_SPEED) b.speed = MAX_SPEED;
    b.x += cos * b.speed * dt;
    b.y += sin * b.speed * DEPTH_SQUASH * dt;
    b.x = Math.min(BOUNDS.x1, Math.max(BOUNDS.x0, b.x));
    b.y = Math.min(BOUNDS.y1, Math.max(BOUNDS.y0, b.y));
    const heelTarget = turn * 0.3 * (0.4 + 0.6 * (b.speed / MAX_SPEED));
    b.heel += (heelTarget - b.heel) * (1 - Math.exp(-dt * 4));
    b.facing += ((cos >= 0 ? 1 : -1) - b.facing) * (1 - Math.exp(-dt * 6));

    if (this.t >= this.nextWake) {
      this.nextWake = this.t + 0.04;
      if (b.speed > 6) {
        this.wake.push({
          x: b.x - cos * 30,
          y: b.y - sin * 30 * DEPTH_SQUASH,
          t: this.t,
          h: b.heading,
        });
      }
    }
    while (this.wake.length && this.t - this.wake[0].t > 2.6) this.wake.shift();
  }

  press(code: string): void {
    if (code === "Escape") {
      this.paused = !this.paused;
      return;
    }
    if (code === "ArrowLeft" || code === "ArrowRight") this.keys.add(code);
  }

  release(code: string): void {
    this.keys.delete(code);
  }

  beamAngle(): number {
    return (((this.t / BEAM_PERIOD) * TAU) % TAU + TAU) % TAU;
  }

  starAlpha(s: Star): number {
    return Math.min(1, Math.max(0, (this.t - s.start) / STAR_FADE));
  }

  starCount(): number {
    let n = 0;
    for (const s of this.stars) if (this.starAlpha(s) >= 0.5) n++;
    return n;
  }

  gullPos(g: GullDef): { x: number; y: number } {
    const x = ((((g.x0 + g.vx * this.t + 30) % 1020) + 1020) % 1020) - 30;
    const y = g.baseY + g.bobAmp * Math.sin((TAU * this.t) / g.bobPeriod + g.phase);
    return { x, y };
  }

  snapshot() {
    const b = this.boat;
    return {
      t: this.t,
      paused: this.paused,
      boat: { x: b.x, y: b.y, heading: b.heading, speed: b.speed, heel: b.heel },
      beamAngle: this.beamAngle(),
      gulls: this.gulls.map((g) => this.gullPos(g)),
      stars: this.starCount(),
    };
  }
}

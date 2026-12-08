// Pure rules of Shuttle: world constants, the fixed-step integrator, the shot
// table and the line calls of GAME.md sections 3-10. No DOM and no game state
// lives here, so both the engine and the CPU can use it, and tests can run it
// in plain Node.

export type Side = "player" | "cpu";
export type Mode = "singles" | "doubles";
export type Difficulty = "easy" | "normal" | "hard";
export type ShotKind = "serve" | "clear" | "drop" | "smash";
export type LineCall = "in" | "out" | "net" | "short";

// Section 3: world.
export const NET_X = 0;
export const NET_HEIGHT = 1.524;
export const BACK_LINE = 6.7;
export const SHORT_SERVICE_LINE = 1.98;
export const DOUBLES_LONG_SERVICE_LINE = 5.94;
export const LINE_TOLERANCE = 1e-9;

// Section 4: time.
export const TICKS_PER_SECOND = 120;
export const DT = 1 / TICKS_PER_SECOND;

// Section 5: shuttle physics.
export const GRAVITY = 9.81;
export const DRAG = 0.21;

// Section 7: reach and hitting.
export const REACH = 0.8;
export const HIT_MIN_HEIGHT = 0.3;
export const HIT_MAX_HEIGHT = 2.9;
export const SMASH_MIN_HEIGHT = 2.0;
// Height the CPU (and a partner) aims to intercept a descending shuttle at.
export const INTERCEPT_HEIGHT = 1.5;

export interface Vec2 {
  x: number;
  y: number;
}

export interface Velocity {
  vx: number;
  vy: number;
}

export interface ShuttleBody extends Vec2, Velocity {}

export function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

export function opponent(side: Side): Side {
  return side === "player" ? "cpu" : "player";
}

// "the shuttle is on that side's half (player: x < 0; CPU: x > 0)"
export function onSide(side: Side, x: number): boolean {
  return side === "player" ? x < 0 : x > 0;
}

// Section 5, one tick of semi-implicit Euler with quadratic drag.
export function integrate(body: ShuttleBody, dt: number = DT): void {
  const speed = Math.sqrt(body.vx * body.vx + body.vy * body.vy);
  body.vx += -DRAG * speed * body.vx * dt;
  body.vy += (-GRAVITY - DRAG * speed * body.vy) * dt;
  body.x += body.vx * dt;
  body.y += body.vy * dt;
}

export interface ShotSpec {
  speed: number;
  angleDeg: number;
}

// Section 6: one row per kind of shot. Angle is measured from the horizontal,
// toward the opponent, positive upward.
export const SHOTS: Record<ShotKind, ShotSpec> = {
  serve: { speed: 26, angleDeg: 45 },
  clear: { speed: 30, angleDeg: 45 },
  drop: { speed: 9, angleDeg: 25 },
  smash: { speed: 30, angleDeg: -6 },
};

// direction is +1 for the player (vx > 0) and -1 for the CPU (mirrored: vx < 0,
// same vy).
export function shotVelocity(kind: ShotKind, direction: number): Velocity {
  const spec = SHOTS[kind];
  const angle = (spec.angleDeg * Math.PI) / 180;
  return {
    vx: direction * spec.speed * Math.cos(angle),
    vy: spec.speed * Math.sin(angle),
  };
}

// Section 10a: interpolated height where the path crossed x = 0 during a tick,
// or null when the sign of x did not change.
export function netCrossing(prevX: number, prevY: number, x: number, y: number): number | null {
  const crossed = (prevX < 0 && x >= 0) || (prevX > 0 && x <= 0);
  if (!crossed) return null;
  const t = (NET_X - prevX) / (x - prevX);
  return prevY + t * (y - prevY);
}

// Interpolated x where the path reaches y = 0 during a tick.
export function floorCrossing(prevX: number, prevY: number, x: number, y: number): number {
  const t = (0 - prevY) / (y - prevY);
  return prevX + t * (x - prevX);
}

export interface CallResult {
  call: LineCall;
  winner: Side;
}

// Section 10b (and the doubles long service line of GAME.md-stretch section 1),
// in the exact order the spec gives.
export function callForLanding(
  landingX: number,
  lastHitter: Side,
  serve: boolean,
  mode: Mode,
): CallResult {
  const receiver = opponent(lastHitter);
  const ownHalf =
    lastHitter === "player" ? landingX < 0 || Math.abs(landingX) <= LINE_TOLERANCE : landingX > 0 || Math.abs(landingX) <= LINE_TOLERANCE;
  if (ownHalf) return { call: "net", winner: receiver };
  if (Math.abs(landingX) > BACK_LINE + LINE_TOLERANCE) return { call: "out", winner: receiver };
  if (mode === "doubles" && serve && Math.abs(landingX) > DOUBLES_LONG_SERVICE_LINE + LINE_TOLERANCE) {
    return { call: "out", winner: receiver };
  }
  if (serve && Math.abs(landingX) < SHORT_SERVICE_LINE - LINE_TOLERANCE) {
    return { call: "short", winner: receiver };
  }
  return { call: "in", winner: landingX > 0 ? "player" : "cpu" };
}

export interface FlightOptions {
  serve: boolean;
  mode: Mode;
  lastHitter: Side;
}

export interface FlightResult {
  call: LineCall | null;
  landingX: number | null;
  // Height at which the path crossed the net, null when it never crossed.
  crossingY: number | null;
  // First x at which the path descends through INTERCEPT_HEIGHT, null when it
  // never does (a launch that already starts below it, for example).
  interceptX: number | null;
  ticks: number;
}

// Runs the section 5 integrator forward and applies the section 10 calls to the
// path. Used by the CPU to predict and by the shot choice to validate a shot.
export function simulateFlight(start: ShuttleBody, opts: FlightOptions): FlightResult {
  const body: ShuttleBody = { x: start.x, y: start.y, vx: start.vx, vy: start.vy };
  let interceptX: number | null = null;
  let crossingY: number | null = null;
  // 120 s is far beyond any real flight; this only guards against a bad input.
  const maxTicks = TICKS_PER_SECOND * 120;
  for (let i = 0; i < maxTicks; i++) {
    const prevX = body.x;
    const prevY = body.y;
    integrate(body);
    if (interceptX === null && body.vy < 0 && prevY >= INTERCEPT_HEIGHT && body.y < INTERCEPT_HEIGHT) {
      const t = (INTERCEPT_HEIGHT - prevY) / (body.y - prevY);
      interceptX = prevX + t * (body.x - prevX);
    }
    const crossing = netCrossing(prevX, prevY, body.x, body.y);
    if (crossing !== null) {
      if (crossingY === null) crossingY = crossing;
      if (crossing <= NET_HEIGHT + LINE_TOLERANCE) {
        return { call: "net", landingX: null, crossingY: crossing, interceptX, ticks: i + 1 };
      }
    }
    if (body.y <= 0) {
      const landing = floorCrossing(prevX, prevY, body.x, body.y);
      const result = callForLanding(landing, opts.lastHitter, opts.serve, opts.mode);
      return { call: result.call, landingX: landing, crossingY, interceptX, ticks: i + 1 };
    }
  }
  return { call: null, landingX: null, crossingY: null, interceptX, ticks: maxTicks };
}

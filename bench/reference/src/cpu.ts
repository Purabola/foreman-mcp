// The CPU opponent of GAME.md section 12: difficulty table, prediction, shot
// choice and the reaction/movement brain used by the CPU and by both partners
// in doubles (GAME.md-stretch section 1).

import {
  BACK_LINE,
  SMASH_MIN_HEIGHT,
  clamp,
  onSide,
  opponent,
  shotVelocity,
  simulateFlight,
  type Difficulty,
  type Mode,
  type ShuttleBody,
  type ShotKind,
  type Side,
  type Vec2,
} from "./physics.ts";

export interface CpuProfile {
  speed: number;
  reactionTicks: number;
  smashChance: number;
  dropChance: number;
}

export const CPU_PROFILES: Record<Difficulty, CpuProfile> = {
  easy: { speed: 3.0, reactionTicks: 60, smashChance: 0, dropChance: 0.2 },
  normal: { speed: 4.0, reactionTicks: 36, smashChance: 0.35, dropChance: 0.35 },
  hard: { speed: 5.0, reactionTicks: 18, smashChance: 0.6, dropChance: 0.45 },
};

export const DIFFICULTY_ORDER: readonly Difficulty[] = ["easy", "normal", "hard"];

// One brain per CPU-controlled figure. x moves toward `target`, clamped to
// [min, max]; after a hit the target is the figure's home.
export interface Brain {
  side: Side;
  home: number;
  min: number;
  max: number;
  target: number;
  chase: boolean;
  reaction: number;
  reactionPending: boolean;
}

export function createBrain(side: Side, home: number, min: number, max: number): Brain {
  return { side, home, min, max, target: home, chase: false, reaction: 0, reactionPending: false };
}

export function resetBrain(brain: Brain): void {
  brain.target = brain.home;
  brain.chase = false;
  brain.reaction = 0;
  brain.reactionPending = false;
}

// "When the player hits, or serves, or calls launch with by: 'player', the CPU
// starts its reaction timer. Until the timer runs out the CPU keeps doing what
// it was doing."
export function startReaction(brain: Brain, profile: CpuProfile): void {
  brain.reaction = profile.reactionTicks;
  brain.reactionPending = true;
  brain.chase = false;
}

// "When the timer runs out, the CPU predicts once for that flight." The
// prediction is only valid while the shuttle is in play; otherwise the brain
// simply heads home.
export function decideChase(
  brain: Brain,
  shuttle: ShuttleBody,
  serve: boolean,
  mode: Mode,
  lastHitter: Side,
): void {
  const flight = simulateFlight(shuttle, { serve, mode, lastHitter });
  const landsOnOwnSide = flight.call === "in" && flight.landingX !== null && onSide(brain.side, flight.landingX);
  if (!landsOnOwnSide) {
    // "the CPU does not chase and never hits that shuttle"
    brain.chase = false;
    brain.target = brain.home;
    return;
  }
  const intercept = flight.interceptX;
  const aim =
    intercept !== null && onSide(brain.side, intercept) ? intercept : (flight.landingX as number);
  brain.chase = true;
  brain.target = clamp(aim, brain.min, brain.max);
}

// "The CPU moves toward the target at its speed, stopping on it and never
// overshooting."
export function stepBrainMovement(brain: Brain, x: number, speed: number, dt: number): number {
  const step = speed * dt;
  const delta = brain.target - x;
  const moved = Math.abs(delta) <= step ? brain.target : x + Math.sign(delta) * step;
  return clamp(moved, brain.min, brain.max);
}

export interface ShotChoice {
  kind: ShotKind;
  // The RNG values drawn, in order. Tests use this to check the exact draws.
  draws: number[];
}

// GAME.md section 12, "Choosing the shot". The draws are fixed: r1 only when
// the contact is high enough for a smash, then r2 always.
export function chooseShot(
  rng: () => number,
  contact: Vec2,
  side: Side,
  difficulty: Difficulty,
  mode: Mode,
): ShotKind {
  return chooseShotDetailed(rng, contact, side, difficulty, mode).kind;
}

export function chooseShotDetailed(
  rng: () => number,
  contact: Vec2,
  side: Side,
  difficulty: Difficulty,
  mode: Mode,
): ShotChoice {
  const profile = CPU_PROFILES[difficulty];
  const draws: number[] = [];
  const candidates: ShotKind[] = [];
  if (contact.y >= SMASH_MIN_HEIGHT) {
    const r1 = rng();
    draws.push(r1);
    if (r1 < profile.smashChance) candidates.push("smash");
  }
  const r2 = rng();
  draws.push(r2);
  if (r2 < profile.dropChance) candidates.push("drop", "clear");
  else candidates.push("clear", "drop");

  const direction = side === "player" ? 1 : -1;
  const target = opponent(side);
  for (const kind of candidates) {
    const velocity = shotVelocity(kind, direction);
    const flight = simulateFlight(
      { x: contact.x, y: contact.y, vx: velocity.vx, vy: velocity.vy },
      { serve: false, mode, lastHitter: side },
    );
    const landsOnTargetSide =
      flight.landingX !== null &&
      onSide(target, flight.landingX) &&
      Math.abs(flight.landingX) <= BACK_LINE;
    if (flight.call === "in" && landsOnTargetSide) return { kind, draws };
  }
  // "If no candidate qualifies, play a clear."
  return { kind: "clear", draws };
}

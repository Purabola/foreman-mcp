// The game itself: GAME.md sections 4-15. Pure TypeScript, no DOM. Everything
// the canvas, the sound engine and the test hook need is reachable from here.

import {
  CPU_PROFILES,
  DIFFICULTY_ORDER,
  chooseShot,
  createBrain,
  decideChase,
  resetBrain,
  startReaction,
  stepBrainMovement,
  type Brain,
} from "./cpu.ts";
import {
  DT,
  HIT_MAX_HEIGHT,
  HIT_MIN_HEIGHT,
  LINE_TOLERANCE,
  NET_HEIGHT,
  NET_X,
  REACH,
  SMASH_MIN_HEIGHT,
  TICKS_PER_SECOND,
  callForLanding,
  clamp,
  floorCrossing,
  integrate,
  netCrossing,
  onSide,
  opponent,
  shotVelocity,
  type Difficulty,
  type LineCall,
  type Mode,
  type ShotKind,
  type Side,
} from "./physics.ts";

export type Screen = "menu" | "playing" | "paused" | "over";
export type Phase = "serve" | "rally" | "point";
export type ServeSide = "right" | "left";
export type SoundName = "hit" | "smash" | "thud" | "net" | "crowd";

export const PLAYER_SPEED = 5.0;
export const PLAYER_MIN = -6.7;
export const PLAYER_MAX = -0.2;
export const CPU_MIN = 0.2;
export const CPU_MAX = 6.7;
export const PARTNER_MIN = -3.35;
export const PARTNER_MAX = -0.2;
export const CPU_PARTNER_MIN = 0.2;
export const CPU_PARTNER_MAX = 3.35;
export const PLAYER_HOME = -3.5;
export const CPU_HOME = 3.5;
export const PARTNER_HOME = -1.5;
export const CPU_PARTNER_HOME = 1.5;

export const SWING_TICKS = 30; // 0.25 s
export const POINT_TICKS = 120; // 1.0 s
export const CPU_SERVE_TICKS = 72; // 0.6 s
export const ACC_UNITS_PER_MS = TICKS_PER_SECOND;
export const ACC_DIVISOR = 1000;

export interface Call {
  call: LineCall;
  x: number;
  winner: Side;
}

export interface GameState {
  screen: Screen;
  difficulty: Difficulty;
  mode: Mode;
  phase: Phase;
  time: number;
  score: { player: number; cpu: number };
  server: Side;
  serveSide: ServeSide;
  rally: number;
  shuttle: { x: number; y: number; vx: number; vy: number; inPlay: boolean };
  player: { x: number };
  cpu: { x: number };
  partner: { x: number };
  cpuPartner: { x: number };
  lastHitter: Side | null;
  lastCall: Call | null;
  winner: Side | null;
  audio: { created: number; lastSound: SoundName | null };
  replay: { active: boolean; frame: number; frames: number };
}

export interface LaunchOptions {
  x: number;
  y: number;
  vx: number;
  vy: number;
  by: Side;
  serve?: boolean;
}

export interface ReplayFrame {
  x: number;
  y: number;
  player: number;
  partner: number;
  cpu: number;
  cpuPartner: number;
}

export interface GameEvents {
  sound?: (name: SoundName) => void;
  hit?: (x: number, y: number, shot: ShotKind, side: Side) => void;
  call?: (call: LineCall, x: number, y: number, winner: Side) => void;
  serve?: (side: Side) => void;
}

// Section 13. The only RNG game state depends on.
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Section 11: game to 11, win by 2, capped at 15.
export function gameWinner(score: { player: number; cpu: number }): Side | null {
  for (const side of ["player", "cpu"] as const) {
    const own = score[side];
    const other = score[opponent(side)];
    if ((own >= 11 && own - other >= 2) || own >= 15) return side;
  }
  return null;
}

// Section 11: "right" when the server's score is even, else "left".
export function serveSideFor(score: number): ServeSide {
  return score % 2 === 0 ? "right" : "left";
}

interface Swing {
  kind: ShotKind;
  ticks: number;
}

export class Game {
  screen: Screen = "menu";
  difficulty: Difficulty = "normal";
  mode: Mode = "singles";
  phase: Phase = "serve";
  score: { player: number; cpu: number } = { player: 0, cpu: 0 };
  server: Side = "player";
  serveSide: ServeSide = "right";
  rally = 0;
  shuttle = { x: PLAYER_HOME + 0.3, y: 1.0, vx: 0, vy: 0, inPlay: false };
  player = { x: PLAYER_HOME };
  cpu = { x: CPU_HOME };
  partner = { x: PARTNER_HOME };
  cpuPartner = { x: CPU_PARTNER_HOME };
  lastHitter: Side | null = null;
  lastCall: Call | null = null;
  winner: Side | null = null;
  audio: { created: number; lastSound: SoundName | null } = { created: 0, lastSound: null };
  events: GameEvents = {};
  ticks = 0;
  frames: ReplayFrame[] = [];
  replay = { active: false, frame: 0 };

  private swing: Swing | null = null;
  private held = new Set<string>();
  private serveTicks = 0;
  private serveFlight = false;
  private pointTimer = 0;
  private pointJustSet = false;
  private nextServer: Side | null = null;
  private replayTick = 0;
  private acc = 0;
  private rng: () => number = mulberry32(1);
  private cpuBrain: Brain = createBrain("cpu", CPU_HOME, CPU_MIN, CPU_MAX);
  private cpuPartnerBrain: Brain = createBrain("cpu", CPU_PARTNER_HOME, CPU_PARTNER_MIN, CPU_PARTNER_MAX);
  private partnerBrain: Brain = createBrain("player", PARTNER_HOME, PARTNER_MIN, PARTNER_MAX);

  constructor() {
    this.resetForNewGame();
  }

  // Section 13: reset the RNG to seed n.
  seed(seed: number): void {
    this.rng = mulberry32(seed);
  }

  // Section 4: the integer accumulator. 1000 ms is exactly 120 ticks.
  advance(ms: number): void {
    if (!Number.isFinite(ms) || ms <= 0) return;
    this.acc += ms * ACC_UNITS_PER_MS;
    const ticks = Math.floor(this.acc / ACC_DIVISOR);
    this.acc -= ticks * ACC_DIVISOR;
    for (let i = 0; i < ticks; i++) this.tick();
  }

  state(): GameState {
    return {
      screen: this.screen,
      difficulty: this.difficulty,
      mode: this.mode,
      phase: this.phase,
      time: this.ticks / TICKS_PER_SECOND,
      score: { player: this.score.player, cpu: this.score.cpu },
      server: this.server,
      serveSide: this.serveSide,
      rally: this.rally,
      shuttle: {
        x: this.shuttle.x,
        y: this.shuttle.y,
        vx: this.shuttle.vx,
        vy: this.shuttle.vy,
        inPlay: this.shuttle.inPlay,
      },
      player: { x: this.player.x },
      cpu: { x: this.cpu.x },
      partner: { x: this.partner.x },
      cpuPartner: { x: this.cpuPartner.x },
      lastHitter: this.lastHitter,
      lastCall: this.lastCall ? { call: this.lastCall.call, x: this.lastCall.x, winner: this.lastCall.winner } : null,
      winner: this.winner,
      audio: { created: this.audio.created, lastSound: this.audio.lastSound },
      replay: { active: this.replay.active, frame: this.replay.frame, frames: this.frames.length },
    };
  }

  // ---- input -------------------------------------------------------------

  keyDown(code: string): void {
    if (this.replay.active) {
      if (code === "Escape") this.endReplay();
      return;
    }
    switch (this.screen) {
      case "menu":
        this.menuKey(code);
        return;
      case "paused":
        if (code === "Escape") this.screen = "playing";
        return;
      case "over":
        if (code === "Enter") this.toMenu();
        else if (code === "KeyR") this.startReplay();
        return;
      case "playing":
        this.playKey(code);
        return;
    }
  }

  keyUp(code: string): void {
    this.held.delete(code);
  }

  private menuKey(code: string): void {
    const index = DIFFICULTY_ORDER.indexOf(this.difficulty);
    if (code === "ArrowUp") {
      this.difficulty = DIFFICULTY_ORDER[Math.max(0, index - 1)];
    } else if (code === "ArrowDown") {
      this.difficulty = DIFFICULTY_ORDER[Math.min(DIFFICULTY_ORDER.length - 1, index + 1)];
    } else if (code === "ArrowLeft" || code === "ArrowRight") {
      this.mode = this.mode === "singles" ? "doubles" : "singles";
    } else if (code === "Enter") {
      this.startGame();
    }
  }

  private playKey(code: string): void {
    if (code === "ArrowLeft" || code === "ArrowRight") {
      this.held.add(code);
      return;
    }
    if (code === "Escape") {
      this.screen = "paused";
      return;
    }
    if (code === "KeyR") {
      if (this.phase === "point") this.startReplay();
      return;
    }
    if (code === "Space") {
      if (this.phase === "serve" && this.server === "player") this.serveLaunch("player");
      return;
    }
    if (code === "KeyZ") this.armSwing("clear");
    else if (code === "KeyX") this.armSwing("drop");
    else if (code === "KeyC") this.armSwing("smash");
  }

  // Section 7: a swing is armed for 0.25 s; presses in the serve phase do
  // nothing.
  private armSwing(kind: ShotKind): void {
    if (this.screen !== "playing" || this.phase === "serve") return;
    this.swing = { kind, ticks: SWING_TICKS };
  }

  // ---- screens -----------------------------------------------------------

  startGame(): void {
    this.resetForNewGame();
    this.screen = "playing";
    this.playSound("crowd");
  }

  private toMenu(): void {
    this.resetForNewGame();
    this.screen = "menu";
  }

  private resetForNewGame(): void {
    this.score = { player: 0, cpu: 0 };
    this.server = "player";
    this.serveSide = "right";
    this.winner = null;
    this.lastCall = null;
    this.nextServer = null;
    this.ticks = 0;
    this.acc = 0;
    this.frames = [];
    this.replay.active = false;
    this.replay.frame = 0;
    this.replayTick = 0;
    this.held.clear();
    this.enterServePhase();
  }

  // Section 11: positions reset, rally 0, server and serveSide updated.
  private enterServePhase(): void {
    if (this.nextServer !== null) {
      this.server = this.nextServer;
      this.nextServer = null;
    }
    this.serveSide = serveSideFor(this.score[this.server]);
    this.phase = "serve";
    this.rally = 0;
    this.lastHitter = null;
    this.serveFlight = false;
    this.serveTicks = 0;
    this.swing = null;
    this.pointTimer = 0;
    this.pointJustSet = false;
    this.player.x = PLAYER_HOME;
    this.cpu.x = CPU_HOME;
    this.partner.x = PARTNER_HOME;
    this.cpuPartner.x = CPU_PARTNER_HOME;
    resetBrain(this.cpuBrain);
    resetBrain(this.cpuPartnerBrain);
    resetBrain(this.partnerBrain);
    this.holdShuttle();
  }

  private holdShuttle(): void {
    const serverX = this.server === "player" ? this.player.x : this.cpu.x;
    const direction = this.server === "player" ? 1 : -1;
    this.shuttle.x = serverX + 0.3 * direction;
    this.shuttle.y = 1.0;
    this.shuttle.vx = 0;
    this.shuttle.vy = 0;
    this.shuttle.inPlay = false;
  }

  // ---- test hook ---------------------------------------------------------

  // Section 15: puts the shuttle in play from an arbitrary state. No sound.
  launch(opts: LaunchOptions): void {
    if (this.screen !== "playing") return;
    if (this.phase !== "serve" && this.phase !== "rally") return;
    const shuttle = this.shuttle;
    shuttle.x = opts.x;
    shuttle.y = opts.y;
    shuttle.vx = opts.vx;
    shuttle.vy = opts.vy;
    shuttle.inPlay = true;
    this.lastHitter = opts.by;
    this.phase = "rally";
    this.rally += 1;
    this.serveFlight = opts.serve === true;
    this.clearFrames();
    this.startReactions(opponent(opts.by));
  }

  // ---- one tick ----------------------------------------------------------

  // Section 18.
  private tick(): void {
    if (this.replay.active) {
      this.advanceReplay();
      return;
    }
    if (this.screen !== "playing") return;
    this.ticks += 1;
    switch (this.phase) {
      case "serve":
        this.movePlayer();
        this.holdShuttle();
        this.runTimers();
        break;
      case "rally": {
        this.movePlayer();
        this.moveCpuSide();
        this.hitChecks();
        const prevX = this.shuttle.x;
        const prevY = this.shuttle.y;
        if (this.shuttle.inPlay) integrate(this.shuttle);
        this.lineCalls(prevX, prevY);
        this.runTimers();
        break;
      }
      case "point":
        this.runTimers();
        break;
    }
    if (this.phase === "rally") this.recordFrame();
  }

  private movePlayer(): void {
    const left = this.held.has("ArrowLeft");
    const right = this.held.has("ArrowRight");
    if (left === right) return;
    const direction = right ? 1 : -1;
    this.player.x = clamp(this.player.x + direction * PLAYER_SPEED * DT, PLAYER_MIN, PLAYER_MAX);
  }

  private moveCpuSide(): void {
    const speed = CPU_PROFILES[this.difficulty].speed;
    this.cpu.x = stepBrainMovement(this.cpuBrain, this.cpu.x, speed, DT);
    if (this.mode === "doubles") {
      this.cpuPartner.x = stepBrainMovement(this.cpuPartnerBrain, this.cpuPartner.x, speed, DT);
      this.partner.x = stepBrainMovement(this.partnerBrain, this.partner.x, speed, DT);
    }
  }

  private hitChecks(): void {
    if (!this.shuttle.inPlay) return;
    if (this.swing) {
      const main = this.canHit(this.player.x, "player");
      const partner = this.mode === "doubles" && this.canHit(this.partner.x, "player");
      if (main || partner) {
        const kind = this.swing.kind;
        this.swing = null;
        this.strike("player", kind);
        return;
      }
    }
    if (!this.shuttle.inPlay) return;
    this.cpuHitCheck();
  }

  private cpuHitCheck(): void {
    const main = this.cpuBrain.chase && this.canHit(this.cpu.x, "cpu");
    const partner = this.mode === "doubles" && this.cpuPartnerBrain.chase && this.canHit(this.cpuPartner.x, "cpu");
    if (!main && !partner) return;
    const contact = { x: this.shuttle.x, y: this.shuttle.y };
    const kind = chooseShot(this.rng, contact, "cpu", this.difficulty, this.mode);
    this.cpuBrain.chase = false;
    this.cpuBrain.target = this.cpuBrain.home;
    this.cpuPartnerBrain.chase = false;
    this.cpuPartnerBrain.target = this.cpuPartnerBrain.home;
    this.strike("cpu", kind);
  }

  // Section 7: can this figure hit the shuttle right now?
  private canHit(figureX: number, side: Side): boolean {
    const shuttle = this.shuttle;
    return (
      shuttle.inPlay &&
      onSide(side, shuttle.x) &&
      this.lastHitter !== side &&
      Math.abs(shuttle.x - figureX) <= REACH + LINE_TOLERANCE &&
      shuttle.y >= HIT_MIN_HEIGHT - LINE_TOLERANCE &&
      shuttle.y <= HIT_MAX_HEIGHT + LINE_TOLERANCE
    );
  }

  // Section 6 and 7: launch a shot from the shuttle's current position.
  private strike(side: Side, kind: ShotKind): void {
    const shuttle = this.shuttle;
    // A smash needs a contact height of at least 2.0 m.
    const actual: ShotKind = kind === "smash" && shuttle.y < SMASH_MIN_HEIGHT ? "clear" : kind;
    const velocity = shotVelocity(actual, side === "player" ? 1 : -1);
    shuttle.vx = velocity.vx;
    shuttle.vy = velocity.vy;
    shuttle.inPlay = true;
    this.lastHitter = side;
    this.rally += 1;
    this.serveFlight = false;
    this.swing = null;
    this.playSound(actual === "smash" ? "smash" : "hit");
    this.events.hit?.(shuttle.x, shuttle.y, actual, side);
    this.startReactions(opponent(side));
  }

  // Section 9: a serve launches at once from the held shuttle.
  private serveLaunch(side: Side): void {
    if (this.phase !== "serve" || this.server !== side) return;
    this.holdShuttle();
    const shuttle = this.shuttle;
    const velocity = shotVelocity("serve", side === "player" ? 1 : -1);
    shuttle.vx = velocity.vx;
    shuttle.vy = velocity.vy;
    shuttle.inPlay = true;
    this.phase = "rally";
    this.rally = 1;
    this.lastHitter = side;
    this.serveFlight = true;
    this.swing = null;
    this.clearFrames();
    this.playSound("hit");
    this.events.serve?.(side);
    this.events.hit?.(shuttle.x, shuttle.y, "serve", side);
    this.startReactions(opponent(side));
  }

  // Section 12 reacting: the receiving side starts its reaction timers.
  private startReactions(receivingSide: Side): void {
    const profile = CPU_PROFILES[this.difficulty];
    if (receivingSide === "cpu") {
      startReaction(this.cpuBrain, profile);
      if (this.mode === "doubles") startReaction(this.cpuPartnerBrain, profile);
    } else if (this.mode === "doubles") {
      startReaction(this.partnerBrain, profile);
    }
  }

  // Section 10, in the order the spec gives.
  private lineCalls(prevX: number, prevY: number): void {
    const shuttle = this.shuttle;
    if (!shuttle.inPlay) return;
    const crossingY = netCrossing(prevX, prevY, shuttle.x, shuttle.y);
    if (crossingY !== null && crossingY <= NET_HEIGHT + LINE_TOLERANCE) {
      this.finishCall("net", NET_X, crossingY, opponent(this.lastHitter ?? "player"));
      return;
    }
    if (shuttle.y <= 0) {
      const landing = floorCrossing(prevX, prevY, shuttle.x, shuttle.y);
      const result = callForLanding(landing, this.lastHitter ?? "player", this.serveFlight, this.mode);
      this.finishCall(result.call, landing, 0, result.winner);
    }
  }

  private finishCall(call: LineCall, x: number, y: number, winner: Side): void {
    const shuttle = this.shuttle;
    shuttle.x = x;
    shuttle.y = y;
    shuttle.vx = 0;
    shuttle.vy = 0;
    shuttle.inPlay = false;
    this.lastCall = { call, x, winner };
    this.score[winner] += 1;
    this.nextServer = winner;
    this.playSound(call === "net" ? "net" : "thud");
    this.events.call?.(call, x, y, winner);
    resetBrain(this.cpuBrain);
    resetBrain(this.cpuPartnerBrain);
    resetBrain(this.partnerBrain);
    const finished = gameWinner(this.score);
    if (finished !== null) {
      // "If the point ends the game, the screen becomes 'over' at once
      // instead, with winner set. The phase stays 'rally'."
      this.winner = finished;
      this.screen = "over";
      this.playSound("crowd");
    } else {
      this.phase = "point";
      this.pointTimer = POINT_TICKS;
      this.pointJustSet = true;
    }
  }

  private runTimers(): void {
    // The phase at the start of the timer step: a point phase that ends now
    // must not also count as the first tick of the new serve phase.
    const phase = this.phase;
    if (this.swing) {
      this.swing.ticks -= 1;
      if (this.swing.ticks <= 0) this.swing = null;
    }
    if (phase === "point") {
      if (this.pointJustSet) {
        this.pointJustSet = false;
      } else {
        this.pointTimer -= 1;
        if (this.pointTimer <= 0) {
          this.enterServePhase();
          return;
        }
      }
    }
    if (this.phase === "serve" && this.server === "cpu") {
      this.serveTicks += 1;
      if (this.serveTicks >= CPU_SERVE_TICKS) this.serveLaunch("cpu");
    }
    this.tickBrain(this.cpuBrain);
    this.tickBrain(this.cpuPartnerBrain);
    this.tickBrain(this.partnerBrain);
  }

  private tickBrain(brain: Brain): void {
    if (brain.reactionPending) {
      brain.reactionPending = false;
      return;
    }
    if (brain.reaction <= 0) return;
    brain.reaction -= 1;
    if (brain.reaction > 0) return;
    if (this.shuttle.inPlay) {
      decideChase(brain, this.shuttle, this.serveFlight, this.mode, this.lastHitter ?? opponent(brain.side));
    } else {
      brain.chase = false;
      brain.target = brain.home;
    }
  }

  // ---- replay (GAME.md-stretch section 2) --------------------------------

  private clearFrames(): void {
    this.frames = [];
    this.replay.active = false;
    this.replay.frame = 0;
    this.replayTick = 0;
  }

  private recordFrame(): void {
    this.frames.push({
      x: this.shuttle.x,
      y: this.shuttle.y,
      player: this.player.x,
      partner: this.partner.x,
      cpu: this.cpu.x,
      cpuPartner: this.cpuPartner.x,
    });
  }

  startReplay(): void {
    if (this.replay.active || this.frames.length === 0) return;
    this.replay.active = true;
    this.replay.frame = 0;
    this.replayTick = 0;
  }

  endReplay(): void {
    this.replay.active = false;
  }

  // One recorded frame every 2 ticks; the replay ends when it has shown them
  // all.
  private advanceReplay(): void {
    this.replayTick += 1;
    if (this.replayTick < 2) return;
    this.replayTick = 0;
    this.replay.frame += 1;
    if (this.replay.frame >= this.frames.length) {
      this.replay.frame = this.frames.length;
      this.replay.active = false;
    }
  }

  // ---- sound -------------------------------------------------------------

  playSound(name: SoundName): void {
    this.audio.lastSound = name;
    this.events.sound?.(name);
  }
}

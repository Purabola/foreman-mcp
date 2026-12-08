// Entry point (GAME.md section 2): builds the game, the render loop and the
// window.__game test hook of section 15.

import { SoundEngine } from "./audio.ts";
import { Game, type GameState, type LaunchOptions } from "./engine.ts";
import { attachInput } from "./input.ts";
import { Renderer } from "./render.ts";

interface GameHook {
  seed(n: number): void;
  manual(on: boolean): void;
  step(ms: number): void;
  press(code: string): void;
  release(code: string): void;
  launch(opts: LaunchOptions): void;
  state(): GameState;
}

declare global {
  interface Window {
    __game: GameHook;
  }
}

const canvas = document.getElementById("court");
if (!(canvas instanceof HTMLCanvasElement)) {
  throw new Error('Shuttle needs <canvas id="court" width="960" height="540"> in the page');
}

const game = new Game();
const sound = new SoundEngine(game);
const renderer = new Renderer(canvas, game);

game.events = {
  sound: (name) => sound.play(name),
  hit: (x, y, kind, side) => renderer.onHit(x, y, kind, side),
  call: (call, x, y) => renderer.onCall(call, x, y),
  serve: (side) => renderer.onServe(side),
};

attachInput(game, () => sound.unlock());

let manualMode = false;

window.__game = {
  seed(n: number): void {
    game.seed(n);
  },
  manual(on: boolean): void {
    manualMode = on;
  },
  step(ms: number): void {
    game.advance(ms);
    renderer.draw();
  },
  press(code: string): void {
    sound.unlock();
    game.keyDown(code);
  },
  release(code: string): void {
    game.keyUp(code);
  },
  launch(opts: LaunchOptions): void {
    game.launch(opts);
  },
  state(): GameState {
    return game.state();
  },
};

// Section 4: the real-time loop uses the same accumulator, clamped to 250 ms
// per frame. manual(true) stops it advancing the simulation.
let lastFrame = performance.now();
function frame(): void {
  // performance.now() rather than the rAF timestamp: after a long frame the
  // rAF timestamp can be far in the past, which would confuse the animations.
  const now = performance.now();
  const elapsed = Math.min(250, Math.max(0, now - lastFrame));
  lastFrame = now;
  if (!manualMode) game.advance(elapsed);
  renderer.draw(now);
  requestAnimationFrame(frame);
}

renderer.draw();
requestAnimationFrame(frame);

import { Sim } from "./sim";
import { render } from "./draw";

const canvas = document.getElementById("scene") as HTMLCanvasElement;
const ctx = canvas.getContext("2d")!;
const sim = new Sim(1);
let manual = false;
let last = 0;

export interface SceneHook {
  seed(n: number): void;
  manual(on: boolean): void;
  step(ms: number): void;
  press(code: string): void;
  release(code: string): void;
  state(): ReturnType<Sim["snapshot"]>;
}
declare global {
  interface Window {
    __scene: SceneHook;
  }
}

function frame(now: number): void {
  if (!manual) {
    const dt = last ? Math.min(50, now - last) : 0;
    sim.step(dt);
  }
  last = now;
  render(ctx, sim);
  requestAnimationFrame(frame);
}

window.__scene = {
  seed(n) {
    sim.seed(n);
    render(ctx, sim);
  },
  manual(on) {
    manual = !!on;
    last = 0;
    render(ctx, sim);
  },
  step(ms) {
    sim.step(ms);
    render(ctx, sim);
  },
  press(code) {
    sim.press(code);
    render(ctx, sim);
  },
  release(code) {
    sim.release(code);
  },
  state: () => sim.snapshot(),
};

window.addEventListener("keydown", (e) => {
  if (e.code === "ArrowLeft" || e.code === "ArrowRight" || e.code === "Escape") {
    e.preventDefault();
    if (e.repeat) return;
    sim.press(e.code);
    if (manual) render(ctx, sim);
  }
});
window.addEventListener("keyup", (e) => sim.release(e.code));
window.addEventListener("blur", () => sim.keys.clear());

requestAnimationFrame(frame);

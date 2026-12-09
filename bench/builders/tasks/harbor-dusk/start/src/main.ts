// Stub: draws a flat background and exposes a hook that is not built yet.
const canvas = document.getElementById("scene") as HTMLCanvasElement;
const ctx = canvas.getContext("2d")!;
ctx.fillStyle = "#223";
ctx.fillRect(0, 0, canvas.width, canvas.height);

const notImplemented = (): never => {
  throw new Error("not implemented");
};

export interface SceneHook {
  seed(n: number): void;
  manual(on: boolean): void;
  step(ms: number): void;
  press(code: string): void;
  release(code: string): void;
  state(): unknown;
}

declare global {
  interface Window {
    __scene: SceneHook;
  }
}

window.__scene = {
  seed: notImplemented,
  manual: notImplemented,
  step: notImplemented,
  press: notImplemented,
  release: notImplemented,
  state: notImplemented,
};

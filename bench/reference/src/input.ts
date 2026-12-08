// Keyboard input for GAME.md section 14. Keys act on press (auto-repeat is
// ignored); movement keys act while held. press()/release() in the test hook go
// through exactly these handlers.

import type { Game } from "./engine.ts";

const HANDLED = new Set([
  "ArrowLeft",
  "ArrowRight",
  "ArrowUp",
  "ArrowDown",
  "Space",
  "Enter",
  "Escape",
  "KeyZ",
  "KeyX",
  "KeyC",
  "KeyR",
]);

export function attachInput(game: Game, unlock: () => void): () => void {
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.repeat) return;
    if (HANDLED.has(event.code)) event.preventDefault();
    // Section 17: the first key press, real or through press(), unlocks audio.
    unlock();
    game.keyDown(event.code);
  };
  const onKeyUp = (event: KeyboardEvent): void => {
    if (HANDLED.has(event.code)) event.preventDefault();
    game.keyUp(event.code);
  };
  window.addEventListener("keydown", onKeyDown);
  window.addEventListener("keyup", onKeyUp);
  return () => {
    window.removeEventListener("keydown", onKeyDown);
    window.removeEventListener("keyup", onKeyUp);
  };
}

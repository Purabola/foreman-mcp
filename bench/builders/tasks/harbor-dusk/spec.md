# Harbor at dusk: an interactive canvas scene

Build a small, good-looking interactive scene on one canvas: a sailboat in a harbor at dusk. A lighthouse beam sweeps over the water, the player steers the boat with the arrow keys. A blind judge will compare screenshots of your scene with another builder's, and a person will play it. Looks matter as much as behavior. Do not stop at a flat, correct-but-ugly scene.

Stack: Vite + TypeScript, already set up in the project. Canvas 2D only. No libraries, no image files, no audio, no network, no web fonts (system fonts only). Draw everything with code.

## Files you own

- `src/main.ts`: canvas lookup, input, loop, the `window.__scene` hook. Replace the stub.
- `src/sim.ts`: simulation (pure state, no drawing).
- `src/draw.ts`: all drawing.
- You may add more files under `src/`. Do not edit `index.html`, `package.json`, `tsconfig.json`.

`index.html` already contains `<canvas id="scene" width="960" height="540">` shown at 960x540 CSS px. Keep the canvas size. Test command: `npm test` (type check only; it must pass). Also run `npm run build` before you finish. Never use `any` to dodge type errors in the hook.

## Coordinates and composition

Canvas 960 x 540. Origin top-left, y grows downward. All numbers below are canvas pixels unless said otherwise. Fractions of the canvas are given in brackets.

- Horizon line: y = 227 [0.42]. Sky above, water below.
- Sun: center x = 288 [0.30]. A flattened disc, radius 46, its center at y = 239, so only the top ~34 px is above the horizon (clip it at the horizon). A broad warm glow (radial, radius ~330, centered at the horizon under the sun) lights the sky around it.
- Harbor wall (a stone mole): from x = 560 to the right edge, top y = 247, bottom y = 290. Stone-block lines on its face. Seen from the side, dark, with a warm sun-side edge.
- Lighthouse on the wall, center x = 806 [0.84]: base y = 252, top of the tower y = 118, half-width 17 at the base and 11 at the top, five alternating bands (bottom band cream, then red, and so on). Gallery rail at y 106..118. Lantern room y 90..106, small roof on top (apex y = 76). The lantern center is (806, 98). This is the beam origin.
- Boat area (the harbor): the boat's waterline-center point (x, y) stays inside x 70..890 and y 300..480. Start at (300, 410), heading 0 (pointing right).
- Gulls fly in the sky band y 112..215 (their centers), against the bright part of the sky so the dark silhouettes read.
- Buoys (decoration, optional but recommended): three small red/white buoys at about (150, 296), (520, 293), (700, 297), blinking a small red light.
- HUD panel top-left at (16, 14), about 196 x 70. Controls hint pill bottom-center, about y 510..534.

## Palette (use these exact hex values as the base; mix in alpha and gradients freely)

Sky gradient, top (y=0) to horizon (y=227):
`#081522` at 0, `#12304a` at 0.30, `#46506d` at 0.58, `#c4685c` at 0.78, `#f59a62` at 0.92, `#ffd28c` at 1.0.
Sun disc: `#fff0b8` to `#ffb458`. Glow: warm `rgba(255,226,150,.95)` fading through `rgba(255,176,102,.65)` and `rgba(236,110,84,.26)` to transparent.
Clouds: 5-7 long thin streaks (height 7-13 px, width 190-380 px) with hot undersides `rgb(255,150,96)` near the sun and cool backs `rgb(98,84,124)` far from it, alpha 0.3-0.55.
Far islands on the horizon: a headland on the left (x -20..215, peak 24 px high, `#2d3556`) and two low hazy ones (x 430..640, 5-9 px high, `#4c5176` to `#5c5a80`).
Water base gradient from y=227 to 540: `#e49066` (just under the horizon, mirrors the sky), `#a77682` at 0.06, `#4a6580` at 0.20, `#24506a` at 0.50, `#0f3042` at 1.0.
Wave crest light: teal `rgba(150,200,214,a)` away from the lights, warm `rgba(255,206,150,a)` near x=288, pale gold near x=806.
Beam / lantern light: `#fff1c0` family, drawn additively (`globalCompositeOperation = "lighter"`).
Stone wall: `#464658` to `#151827` top to bottom, joints `rgba(10,12,22,.7)`, top walkway `#d79a78` (left) to `#4d4c62` (right).
Lighthouse: cream `#eadfcf`, red `#c3432f`, trim `#222738`, shade: warm tint on the left (sun side), deep blue `rgba(14,18,44,.68)` on the right.
Boat: hull `#2f5273` to `#0d1c2e`, waterline stripe `#e0583f`, deck edge `#f2e8d2`, cabin `#cfc1a6`, mast `#232734`, sails cream `#ffe6bc` to coral `#e6a98e` (jib) and mauve `#a98aa6` to `#f4d3aa` (main), pennant `#e0583f`.
Gulls: `#141b29`. Stars: `#d6e6ff` and `#ffe2b4`. Vignette: `rgba(2,6,12,0)` center to `rgba(2,6,12,.5)` at the corners.
HUD: panel `rgba(5,14,24,.58)` with a `rgba(255,200,140,.32)` border, labels `#f2b184`, values `#fff0d8`.

What must stand out: the warm glow at the horizon against cold teal-navy water and sky, the bright lantern with its beam, the white sails against the dark water. The upper sky must be dark enough for stars. Water must clearly be darker than the sky glow.

## Layers, back to front

1. Sky gradient (only y < 227).
2. Stars (upper sky only, y 6..144).
3. Glow, sun disc, clouds, horizon haze (a faint bright band just above y=227), far islands.
4. Beam through the air (see Lighthouse beam).
5. Water base gradient (y 227..540).
6. Wave ridges that sit behind the boat (see Waves).
7. Warm sky glow lying on the water around x=288, sun reflection column, lighthouse reflection column.
8. Beam light on the water.
9. Harbor wall and lighthouse tower.
10. Buoys, boat wake.
11. The boat (with its soft shadow, a faint flipped reflection, and foam at the waterline).
12. Wave ridges in front of the boat (ridges whose base y is greater than the boat's y).
13. Lantern glow, gulls.
14. Vignette.
15. HUD.
16. Pause overlay (when paused).

Pre-render the static parts (sky, clouds, islands, wall, tower, vignette, water gradient) once into offscreen canvases and draw those with `drawImage`. Per-frame update plus draw must stay under 30 ms in software-rendered headless Chrome (aim for 10 ms). Avoid `shadowBlur` and `filter`.

## Waves: three layers with parallax and depth

Each layer is a stack of ridges. A ridge is a filled polygon from a sine-ish crest line down to the bottom of the canvas, filled with `rgba(6,24,38,a)` (a = 0.11 to 0.19), plus a thin crest stroke. Stacking the fills makes the water darker toward the viewer. Crest `y(x,t) = base + amp * (0.7 sin(p) + 0.3 sin(2.3 p + 1.3)) + 0.5 amp sin(0.55 t + phase)` with `p = 2 pi (x + speed * t) / wavelength + phase`. Waves drift left (x offset grows with t). Farther layers are smaller, slower and lighter:

| layer | ridge base y values | amplitude | wavelength | drift speed | crest stroke |
|---|---|---|---|---|---|
| far | 238, 249, 262, 277 | 1.4 to 2.6 | 46 to 72 | 6 px/s | 1 px, alpha .55 |
| mid | 304, 328, 355, 386 | 3 to 5.2 | 120 to 165 | 15 px/s | 1.6 px, alpha .34 |
| near | 420, 456, 494, 532 | 7 to 11 | 240 to 310 | 32 px/s | 2.6 px, alpha .30 |

Amplitude and wavelength grow from the first to the last ridge of a layer. Each ridge needs its own phase so they do not line up. Waves use simulation time `t`, so pausing freezes them.

## Reflections

- Sun column: at x = 288, from y = 230 to 417, short horizontal dashes (height 1.6 to 3.2 px, additive), wider toward the viewer (width ~14 px at the horizon, up to ~150 px far down), jittering sideways with `sin`. Pale gold near the top (`rgba(255,226,160,*)`), orange lower (`rgba(255,170,100,*)`), fading out.
- Lighthouse column: at x = 806, from y = 294 to 540, dashes `rgba(255,232,170,*)`, widths 7 to 25 px. Its alpha is `0.14 + 0.5 * facing`, where `facing = 0.5 + 0.5 * sin(beamAngle)` (brightest while the beam points at the viewer). Below the wall add a dark soft reflection of the wall (alpha .55 fading to 0 over 32 px).

## Lighthouse beam

`beamAngle` (radians, in [0, 2 pi)) is the azimuth of the beam in the water plane seen from the lighthouse base point B = (806, 262). It starts at 0 and grows by `2 pi / 8` per second (one full turn every 8 s): `beamAngle = (2 pi * t / 8) mod 2 pi`.
- Azimuth 0 points right (off screen), pi/2 points straight at the viewer (down on screen), pi points left along the water, 3 pi/2 points away from the viewer (behind the lighthouse).
- The water plane is drawn with a ground squash of 0.25: the ground point at distance s along azimuth a maps to the screen point `(806 + s cos a, 262 + 0.25 s sin a)`.
- In the air: a pale wedge from the lantern (806, 98) with screen points `(806 + s cos a, 98 + 0.25 s sin a)`, s up to 820, half-angle 0.26 (faint, alpha .2) plus a narrower core (half-angle 0.10, alpha .42), additive, fading with distance. Alpha is scaled by `0.5 + 0.5 * facing`.
- On the water: a wedge from B along the same azimuth, half-angle 0.10, s up to 780, clipped to y >= 227, additive `rgba(255,230,160,*)`, alpha rising from 0 at the base to about .36 at 35% of the length and fading to 0. Add about 170 fixed glints (short bright dashes, 3 to 12 px wide) at random fixed ground points (azimuth 0.12 to pi - 0.12, distance 90 to 730). A glint lights up while the beam azimuth is within 0.125 rad of its own, with a quick twinkle.
- The lantern glass and a radial glow (radius 80, additive) brighten with `facing`.
- When the beam passes over the boat the boat lights up (see Boat). The boat's azimuth is `atan2((boat.y - 262) / 0.25, boat.x - 806)` (add 2 pi if negative). Light amount = `max(0, 1 - |angle difference| / 0.2) ^ 1.3`. Buoys light up the same way (width 0.18).

## The boat

State, all inside `sim.ts`:
- `x, y`: waterline center in canvas px. Start (300, 410).
- `heading` in radians, 0 = pointing right (+x), pi/2 = pointing toward the viewer (+y). Keep it in [0, 2 pi). `ArrowRight` increases it, `ArrowLeft` decreases it, both at exactly **0.9 rad/s** while held.
- `speed` in px/s, starts at 0, never above **70**. The wind blows toward +x at **14 kn** (the HUD shows knots: `speed / 5`, so 70 px/s = 14 kn). Target speed `= 70 * (0.4 + 0.6 * (0.5 + 0.5 cos(heading)))`: 70 sailing with the wind (heading 0), 28 sailing straight into it (heading pi). Speed approaches the target exponentially with a time constant of 2 s: `speed += (target - speed) * (1 - exp(-dt / 2))`.
- Motion per tick: `x += cos(heading) * speed * dt`, `y += sin(heading) * speed * 0.55 * dt` (0.55 is the ground foreshortening). Then clamp x to [70, 890] and y to [300, 480].
- `heel` in radians: target `= turn * 0.30 * (0.4 + 0.6 * speed / 70)` with `turn = +1` while only ArrowRight is held, `-1` while only ArrowLeft is held, else 0. `heel += (target - heel) * (1 - exp(-dt * 4))`. So heel is positive when turning right, negative when turning left, and decays to 0 when the keys are released. Never above 0.36 in magnitude.
- Also keep a smoothed `facing` (render only): eases toward +1 when cos(heading) >= 0, else -1, at rate 6/s. The sprite is mirrored by it and squashed horizontally by `0.6 + 0.4 |cos heading|`, so turning looks like a tack.

Drawing the boat (side view, facing right at facing=1, origin at the waterline center, +y down, in sprite units; scale `sc = 0.62 + 0.55 * (y - 300) / 180`, so it is bigger when closer):
- Hull: sheer line from the stern (-36, -11) curving to the bow (43, -16), bottom curve to (22, 6), (-26, 5). Vertical gradient `#2f5273` to `#0d1c2e`, coral stripe along the side, cream deck edge.
- Mast at x = -1 from y = -12 to -92. Mainsail behind the mast: triangle (-3, -89), (-34, -20), (-3, -20), with a curved back edge and a few seam lines. Jib in front: (1.5, -86), (41, -19), (1.5, -19). Boom from (-1, -20) to (-35, -19). A small cabin box and a flickering red pennant at the masthead.
- Sails sway slightly with time (about 1 px). The boat bobs about 1.3 px at ~0.33 Hz.
- Heel: rotate the whole sprite about the waterline center by `heel`.
- Soft dark shadow ellipse on the water, a flipped, squashed, 20%-alpha reflection under the hull, a pale foam ellipse at the waterline and a small foam bow wave while speed > 8.
- Lit by the beam: add a warm overlay on the sails (`rgba(255,246,214, 0.6 * lit)`), a pale rim on the hull, and a soft additive glow around the boat. The boat must be clearly brighter when the beam is on it than 1.5 s earlier.
- The point (x, y) is the anchor: the boat sprite must sit within roughly x +- 40 and y - 75 .. y + 8 (at scale around 1), because the checks sample that box.

Wake: record a wake point about every 0.04 s of simulation time while speed > 6, at 30 px behind the center along the heading (`x - cos(h)*30`, `y - sin(h)*30*0.55`). Keep points for 2.6 s. Draw each as a pale foam ellipse (`rgba(246,244,236,~0.4 * life^1.7)`) that widens with age (radius `(3 + age * 6) * sc`, height 0.3 of that), and two faint V lines (alpha .2) spreading outward with age. The water just behind the stern must be visibly lighter than the same strip a bit lower on the screen.

## Gulls

Exactly 4 gulls. For each (seeded random): start x in 70..850, base y in 112..208, drift +x at 8..20 px/s (wraps from x = 990 back to x = -30), bobbing `y = baseY + bobAmp * sin(2 pi t / bobPeriod + phase)` with bobAmp 4..7 px and bobPeriod 2.4..3.6 s. Draw as a dark "m"-shaped pair of curved strokes (line width 1.9, wing span 8..13 px each side) whose tips flap at 1.5 to 2.2 Hz, plus a tiny body ellipse. Position and wing phase must be a pure function of `t` and the seed.

## Stars

60 stars. Positions seeded random: x 10..950, y 6..144 (denser near the top, fewer low where the sky is bright). Radius 0.7 to 1.7 px; larger ones get a faint 6 px cross. Star number i (0-based) starts fading in at `t = 0.3 + 0.1 * i` seconds and takes 1.5 s to reach full alpha. Alpha also twinkles by about +-18% with a slow sine, and is reduced for stars lower in the sky. `state().stars` is the count of stars whose fade-in alpha is >= 0.5 (0 at the start, 60 from t = 7 s on).

## HUD and text

All text is drawn on the canvas with `fillText`, system fonts only: `ui-monospace, Menlo, Consolas, monospace` for the HUD, `ui-sans-serif, system-ui, sans-serif` for "Paused".
- HUD panel (top-left): label `WIND` and the value `14 kn` with a small arrow pointing right; label `SPEED` and `x.x kn` (one decimal, `speed / 5`); under them a thin speed bar (track `rgba(255,255,255,.14)`, fill gradient `#ffd08a` to `#ff8a5c`, length proportional to speed / 70).
- Controls hint pill (bottom-center): the text `←  →  steer      Esc  pause`.
- Pause overlay: `rgba(4,10,18,.58)` over the whole canvas, the word `Paused` centered (bold, 64 px, `#fff1d9`), a thin amber rule under it, and `Esc to resume` (14 px) below. The HUD stays visible under the dim layer.

## Controls

- `ArrowLeft` / `ArrowRight`: turn while held (listen to `keydown`/`keyup` on `window`, call `preventDefault`; ignore auto-repeat for Escape).
- `Escape`: toggle pause on key press. While paused nothing moves: `t`, boat, waves, beam, gulls, stars all freeze. The paused frame still renders (with the overlay).
- Clear held keys on window blur.

## Simulation clock and the test hook

Run the simulation in fixed ticks of **5 ms**. `step(ms)` adds `ms` to an accumulator and runs `floor(acc / 5)` ticks; the remainder carries over to the next call. So the result does not depend on how time is split into calls. `t` is `ticks * 5 / 1000` seconds. The real-time loop uses `requestAnimationFrame`, feeds `min(50, now - last)` ms into the same stepping, then draws. If the sim is paused, stepping does nothing.

Expose `window.__scene` with exactly these members:

```ts
interface SceneHook {
  seed(n: number): void;        // reset EVERYTHING to t = 0 from seed n (boat to start, unpaused, keys released, stars/gulls re-randomized); redraw
  manual(on: boolean): void;    // true: stop the real-time loop advancing time, so only step() moves time. false: real-time again. Redraw either way
  step(ms: number): void;       // advance the simulation by ms of simulated time (no-op while paused), then redraw synchronously
  press(code: string): void;    // same as a keydown with KeyboardEvent.code, e.g. "ArrowLeft", "Escape"
  release(code: string): void;  // same as keyup
  state(): State;
}
interface State {
  t: number;                    // seconds of simulated time since seed()
  paused: boolean;
  boat: { x: number; y: number; // canvas px of the waterline center
          heading: number;      // radians in [0, 2 pi), 0 = right, increasing toward the viewer (clockwise on screen)
          speed: number;        // px/s, 0..70
          heel: number };       // radians, positive while turning right
  beamAngle: number;            // radians in [0, 2 pi), see Lighthouse beam
  gulls: { x: number; y: number }[];  // 4 entries, canvas px of each gull's center
  stars: number;                // count of stars with fade alpha >= 0.5 (0..60)
}
```

Rules for the hook:
- `press("Escape")` toggles `paused`; `press("ArrowLeft"|"ArrowRight")` starts turning; `release` stops it. Keyboard events from the real keyboard must give the same result as `press`/`release`.
- Drawing after `step`, `seed`, `manual`, and `press` happens synchronously, so a screenshot taken right after a call shows the new state. This must also work while paused and while `manual(true)`.
- `seed(n)` is deterministic: the same seed and the same calls give identical `state()` output. Different seeds give different gull positions. Use a small seeded PRNG (mulberry32) for stars, gulls and buoy phases. Do not use `Math.random()` for anything that affects state or drawing.
- Time-based motion (waves, twinkle, wing flaps, bob, wake, pennant) all come from simulation time `t`, never from wall-clock time.
- On load: seed 1, real-time loop running.

## Build order (do it in this order)

1. `sim.ts` + `main.ts` with the hook, a flat sky/water so the scene is visible. Run `npm test`.
2. Sky, sun, clouds, islands, stars, wall, lighthouse, water gradient. Run `npm run build`.
3. Waves, reflections, beam, boat, wake, gulls, buoys, HUD, pause overlay, vignette.
4. Look at the result: read the canvas back, or open `dist` in a browser. Check the checklist below.

## Done when

- `npm test` and `npm run build` pass; no console errors; no network requests.
- Horizon is a clear line at y = 227. Upper sky is dark (stars show), the horizon band is bright and warm, the water is much darker than the sky glow and darkens toward the bottom.
- Warm glow centered at x ~ 288 on the horizon, with its reflection column on the water.
- A bright lighthouse and a dark wall on the right third; the beam visibly sweeps once per 8 s, lights the water along its path and the boat when it passes over it.
- The boat turns at 0.9 rad/s, speeds up toward 70 px/s (slower into the wind), heels with the turn, leaves a wake, and never leaves x 70..890, y 300..480.
- Three wave layers visibly move at different speeds; far ones are finer and paler.
- 4 gulls drift and bob; 60 stars fade in over the first 7 s.
- HUD shows `WIND 14 kn`, `SPEED x.x kn`, and the controls hint. `Escape` shows the Paused overlay and freezes everything; `Escape` again resumes.
- Real-time loop averages under 30 ms of update plus draw per frame.

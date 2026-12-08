// Records the media the judge looks at: four deterministic screenshots and a
// short real-time play video, driven only through window.__game.
//
// The video is recorded inside the page with MediaRecorder on
// canvas#court.captureStream(30): Playwright's own recordVideo needs an ffmpeg
// binary that is not installed here, and downloading it is not allowed.
import fsp from "node:fs/promises";
import path from "node:path";
import { startStaticServer } from "./static.mjs";

const FRAME_COUNT = 10;
const DEFAULT_PLAY_SECONDS = 20;

export function playSecondsFromEnv(env = process.env) {
  const value = Number(env.BENCH_PLAY_SECONDS);
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_PLAY_SECONDS;
}

export async function recordMedia({ distDir, gradeDir, playSeconds = playSecondsFromEnv() }) {
  const shotsDir = path.join(gradeDir, "shots");
  const framesDir = path.join(gradeDir, "frames");
  await fsp.mkdir(shotsDir, { recursive: true });
  await fsp.mkdir(framesDir, { recursive: true });

  const errors = [];
  const addError = errorCollector(errors);
  const shots = [];
  const frames = [];
  let video = null;

  const site = await startStaticServer(distDir);
  let browser = null;
  try {
    // Imported here so the judge and playtest commands do not pay for Playwright.
    const { chromium } = await import("playwright");
    browser = await chromium.launch({ channel: "chrome", headless: true });
    await captureScreenshots({ browser, url: site.url, shotsDir, shots, addError });
    const play = await recordPlay({ browser, url: site.url, gradeDir, framesDir, playSeconds, frames, addError });
    video = play.video;
  } catch (error) {
    addError(`media failed: ${error.message}`);
  } finally {
    if (browser) await browser.close().catch(() => {});
    await site.close();
  }
  return { shots, frames, video, errors };
}

function errorCollector(errors) {
  return (message) => {
    if (!message || errors.includes(message) || errors.length >= 30) return;
    errors.push(message);
  };
}

async function captureScreenshots({ browser, url, shotsDir, shots, addError }) {
  const context = await browser.newContext({ viewport: { width: 960, height: 540 } });
  const page = await context.newPage();
  page.on("pageerror", (error) => addError(`page error: ${error.message}`));
  await loadGame(page, url, addError);

  const steps = [
    {
      file: "1-menu.png",
      run: async () => {
        await gameCall(page, "seed", 7);
        await gameCall(page, "manual", true);
      },
    },
    {
      file: "2-serve.png",
      run: async () => {
        await gameCall(page, "press", "Enter");
        const state = await waitForState(page, (s) => s.screen === "playing", 4000);
        if (state?.screen !== "playing") throw new Error(`Enter did not start the game (screen ${state?.screen})`);
        await advance(page, 100);
      },
    },
    {
      file: "3-rally.png",
      run: async () => {
        const before = await gameCall(page, "state");
        if (before?.screen !== "playing") throw new Error(`not playing (screen ${before?.screen})`);
        await gameCall(page, "press", "Space");
        await advance(page, 800);
        const after = await gameCall(page, "state");
        if (!after?.shuttle?.inPlay) throw new Error("no shuttle in play after Space");
      },
    },
    {
      file: "4-over.png",
      run: async () => {
        await playToOver(page);
      },
    },
  ];

  for (const step of steps) {
    try {
      await step.run();
    } catch (error) {
      addError(`${step.file}: ${error.message}`);
    }
    if (await capture(page, path.join(shotsDir, step.file))) shots.push(`shots/${step.file}`);
    else addError(`could not take screenshot ${step.file}`);
  }
  await context.close();
}

// Eleven quick points for the player: a serve from the CPU side that drops on
// the CPU half ends the rally with a player point.
async function playToOver(page) {
  for (let i = 0; i < 400; i += 1) {
    const state = await gameCall(page, "state");
    if (state?.screen === "over") return;
    if (state?.screen === "menu") {
      await gameCall(page, "press", "Enter");
      await advance(page, 32);
      continue;
    }
    if (state?.phase === "serve") {
      await gameCall(page, "launch", { x: 3, y: 0.2, vx: 0, vy: -1, by: "cpu" });
      await advance(page, 1100);
    } else {
      await advance(page, 100);
    }
  }
  throw new Error("game did not reach the over screen");
}

async function recordPlay({ browser, url, gradeDir, framesDir, playSeconds, frames, addError }) {
  const context = await browser.newContext({ viewport: { width: 960, height: 540 } });
  const page = await context.newPage();
  page.on("pageerror", (error) => addError(`page error (play): ${error.message}`));

  // A build without the hook still gets frames: a broken page is evidence.
  const loaded = await loadGame(page, url, addError);
  if (loaded) {
    try {
      await gameCall(page, "seed", 7);
      await gameCall(page, "manual", false);
    } catch (error) {
      addError(`play setup: ${error.message}`);
    }
  }

  let recordingStarted = false;
  try {
    await startRecording(page);
    recordingStarted = true;
  } catch (error) {
    addError(`video: ${error.message}`);
  }

  const playMs = Math.round(playSeconds * 1000);
  const frameEvery = playMs / FRAME_COUNT;
  const started = Date.now();
  let nextFrameAt = frameEvery;
  let frameIndex = 0;
  let held = null;
  let hitCount = 0;

  const saveFrame = async () => {
    frameIndex += 1;
    const name = `f${String(frameIndex).padStart(2, "0")}.png`;
    if (await capture(page, path.join(framesDir, name))) frames.push(`frames/${name}`);
    else addError(`could not save frame ${name}`);
  };

  const releaseHeld = async () => {
    if (!held) return;
    try {
      await gameCall(page, "release", held);
    } catch {
      /* the next state read will report the real problem */
    }
    held = null;
  };

  const drive = async () => {
    if (!loaded) throw new Error("window.__game never became usable");
    const state = await gameCall(page, "state");
    if (!state) return;
    if (state.screen === "over") {
      await gameCall(page, "press", "Enter");
      await page.waitForTimeout(250);
      await gameCall(page, "press", "Enter");
      return;
    }
    if (state.screen === "menu") {
      await gameCall(page, "press", "Enter");
      return;
    }
    const shuttle = state.shuttle;
    if (!shuttle) return;
    const playerX = state.player?.x ?? 0;

    if (state.phase === "serve") {
      if (state.server !== "cpu") await gameCall(page, "press", "Space");
      await releaseHeld();
      return;
    }
    if (!shuttle.inPlay) {
      await releaseHeld();
      return;
    }

    const headingToPlayer = shuttle.vx < 0 || shuttle.x < 0;
    const dx = shuttle.x - playerX;
    if (headingToPlayer) {
      const direction = dx < -0.3 ? "ArrowLeft" : dx > 0.3 ? "ArrowRight" : null;
      if (direction !== held) {
        await releaseHeld();
        if (direction) {
          await gameCall(page, "press", direction);
          held = direction;
        }
      }
    } else {
      await releaseHeld();
    }

    if (Math.abs(dx) < 1.0 && shuttle.y < 3.5 && shuttle.y > 0) {
      hitCount += 1;
      const key = shuttle.y > 2.2 ? "KeyC" : hitCount % 3 === 2 ? "KeyX" : "KeyZ";
      await gameCall(page, "press", key);
      await page.waitForTimeout(30);
      await gameCall(page, "release", key);
    }
  };

  let videoBuffer = null;
  try {
    while (Date.now() - started < playMs) {
      try {
        await drive();
      } catch (error) {
        addError(`play: ${error.message}`);
      }
      const elapsed = Date.now() - started;
      while (frameIndex < FRAME_COUNT && elapsed >= nextFrameAt) {
        await saveFrame();
        nextFrameAt += frameEvery;
      }
      await page.waitForTimeout(50);
    }
  } finally {
    while (frameIndex < FRAME_COUNT) await saveFrame();
    if (recordingStarted) {
      try {
        videoBuffer = await stopRecording(page);
      } catch (error) {
        addError(`video: ${error.message}`);
      }
    }
  }

  await context.close();

  if (!videoBuffer || videoBuffer.length === 0) {
    if (recordingStarted) addError("play.webm is empty");
    return { video: null };
  }
  await fsp.writeFile(path.join(gradeDir, "play.webm"), videoBuffer);
  return { video: "play.webm" };
}

async function loadGame(page, url, addError) {
  try {
    await page.goto(url, { waitUntil: "load", timeout: 15_000 });
  } catch (error) {
    addError(`load failed: ${error.message}`);
    return false;
  }
  try {
    await page.waitForFunction(() => Boolean(window.__game && typeof window.__game.state === "function"), undefined, { timeout: 8000 });
    return true;
  } catch {
    addError("window.__game.state is missing");
    return false;
  }
}

// A missing or broken hook throws; the caller turns that into one grade.json error.
async function gameCall(page, name, arg) {
  return page.evaluate(
    ([method, value]) => {
      const game = window.__game;
      if (!game || typeof game[method] !== "function") throw new Error(`window.__game.${method} is missing`);
      return game[method](value);
    },
    [name, arg],
  );
}

async function advance(page, ms) {
  await page.evaluate((total) => {
    const game = window.__game;
    if (!game || typeof game.step !== "function") throw new Error("window.__game.step is missing");
    for (let done = 0; done < total; done += 16) game.step(Math.min(16, total - done));
  }, ms);
}

async function waitForState(page, predicate, timeoutMs) {
  const started = Date.now();
  let state = null;
  while (Date.now() - started < timeoutMs) {
    state = await gameCall(page, "state");
    if (state && predicate(state)) return state;
    await advance(page, 50);
  }
  return state;
}

async function capture(page, file) {
  const canvas = page.locator("canvas#court").first();
  try {
    if ((await canvas.count()) > 0) {
      await canvas.screenshot({ path: file, timeout: 5000 });
      return true;
    }
  } catch {
    /* an element screenshot can fail on a hidden canvas; the page still has evidence */
  }
  try {
    await page.screenshot({ path: file, timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

async function startRecording(page) {
  await page.evaluate(() => {
    const canvas = document.querySelector("canvas#court");
    if (!(canvas instanceof HTMLCanvasElement)) throw new Error("no canvas#court to record");
    if (typeof canvas.captureStream !== "function" || typeof MediaRecorder === "undefined") {
      throw new Error("this browser cannot record the canvas");
    }
    const types = ["video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm"];
    const mimeType = types.find((type) => MediaRecorder.isTypeSupported(type));
    if (!mimeType) throw new Error("no webm codec for MediaRecorder");
    const recorder = new MediaRecorder(canvas.captureStream(30), { mimeType, videoBitsPerSecond: 2_500_000 });
    const chunks = [];
    recorder.ondataavailable = (event) => {
      if (event.data && event.data.size > 0) chunks.push(event.data);
    };
    recorder.start(1000);
    window.__benchRecorder = { recorder, chunks };
  });
}

async function stopRecording(page) {
  const dataUrl = await page.evaluate(async () => {
    const recorderState = window.__benchRecorder;
    if (!recorderState) throw new Error("recorder was not started");
    const stopped = Promise.race([
      new Promise((resolve) => {
        recorderState.recorder.onstop = () => resolve();
      }),
      new Promise((_, reject) => setTimeout(() => reject(new Error("recorder did not stop")), 10_000)),
    ]);
    if (recorderState.recorder.state !== "inactive") recorderState.recorder.stop();
    await stopped;
    const blob = new Blob(recorderState.chunks, { type: "video/webm" });
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(new Error("could not read the recording"));
      reader.readAsDataURL(blob);
    });
  });
  const comma = dataUrl.indexOf(",");
  if (!dataUrl.startsWith("data:") || comma < 0) throw new Error("recorder returned no data");
  return Buffer.from(dataUrl.slice(comma + 1), "base64");
}

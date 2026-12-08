// The A/B playtest server: two builds of a pair under /a/ and /b/, a scoring
// form, and nothing that could tell you which arm a build came from.
import crypto from "node:crypto";
import http from "node:http";
import path from "node:path";
import { closeServer, listen, rawPathOf, sendHtml, sendText, serveFileOrDir } from "./static.mjs";
import { readJson, readJsonIf, writeJson } from "./util.mjs";

const DEFAULT_PORT = 4400;
const MAX_FORM_BYTES = 64 * 1024;

export async function startPlaytestServer({ root, pairId, port = DEFAULT_PORT, host = "127.0.0.1" }) {
  const scheduleFile = path.join(root, "schedule.json");
  const schedule = readJson(scheduleFile);
  const pair = (schedule.pairs ?? []).find((entry) => entry.id === pairId);
  if (!pair) throw new Error(`pair ${pairId} is not in ${scheduleFile}`);
  const foremanRun = pair.runs?.F;
  const plainRun = pair.runs?.C;
  if (!foremanRun || !plainRun) throw new Error(`pair ${pairId} needs both runs in ${scheduleFile}`);

  const file = path.join(root, "playtest", `${pairId}.json`);
  let record = readJsonIf(file);
  if (!record?.labels?.a || !record?.labels?.b) {
    const flipped = crypto.randomInt(2) === 1;
    record = {
      pairId,
      labels: { a: flipped ? plainRun : foremanRun, b: flipped ? foremanRun : plainRun },
      scores: { a: null, b: null },
      at: Date.now(),
    };
    await writeJson(file, record);
  }

  const dist = {
    a: path.join(root, "runs", record.labels.a, "grade", "dist"),
    b: path.join(root, "runs", record.labels.b, "grade", "dist"),
  };

  const server = http.createServer((req, res) => {
    handleRequest({ req, res, dist, file, getRecord: () => record, setRecord: (next) => (record = next) }).catch((error) => {
      if (!res.headersSent) sendText(res, 500, `server error: ${error.message}`);
      else res.destroy();
    });
  });

  await listen(server, port, host);
  const actualPort = server.address().port;
  return {
    server,
    port: actualPort,
    url: `http://${host}:${actualPort}/`,
    file,
    labels: record.labels,
    close: () => closeServer(server),
  };
}

async function handleRequest({ req, res, dist, file, getRecord, setRecord }) {
  const rawPath = rawPathOf(req);

  if (rawPath === "/score") {
    if (req.method !== "POST") {
      sendText(res, 405, "POST only");
      return;
    }
    await handleScore({ req, res, file, getRecord, setRecord });
    return;
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    sendText(res, 405, "method not allowed");
    return;
  }
  if (rawPath === "/" || rawPath === "/index.html") {
    sendHtml(res, 200, homePage(getRecord()));
    return;
  }
  for (const side of ["a", "b"]) {
    if (rawPath === `/${side}`) {
      res.writeHead(301, { location: `/${side}/`, "cache-control": "no-store" });
      res.end();
      return;
    }
    if (rawPath.startsWith(`/${side}/`)) {
      await serveFileOrDir(dist[side], req, res, rawPath.slice(2));
      return;
    }
  }
  sendText(res, 404, "not found");
}

async function handleScore({ req, res, file, getRecord, setRecord }) {
  let form;
  try {
    form = new URLSearchParams(await readBody(req));
  } catch (error) {
    sendText(res, 400, `could not read the form: ${error.message}`);
    return;
  }
  const scores = {};
  for (const side of ["a", "b"]) {
    const feel = Number(form.get(`${side}-feel`));
    if (!Number.isInteger(feel) || feel < 1 || feel > 10) {
      sendText(res, 400, `score ${side} must be a whole number from 1 to 10`);
      return;
    }
    scores[side] = { feel, notes: (form.get(`${side}-notes`) ?? "").trim() };
  }

  const current = readJsonIf(file) ?? getRecord();
  const next = {
    ...current,
    scores,
    at: Date.now(),
  };
  await writeJson(file, next);
  setRecord(next);
  sendHtml(res, 200, homePage(next, "Saved"));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_FORM_BYTES) {
        reject(new Error("form is too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function homePage(record, message = "") {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Playtest</title>
<style>
  :root { color-scheme: dark; --ink: #e8e8e3; --dim: #9a9a92; --line: #3a3a36; --bg: #17171a; }
  body { margin: 0 auto; max-width: 46rem; padding: 2rem 1.25rem 4rem; background: var(--bg); color: var(--ink);
         font: 16px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
  h1 { font-size: 1.6rem; margin: 0 0 .25rem; letter-spacing: .01em; }
  p { color: var(--dim); margin: 0 0 1.5rem; }
  ul.links { display: flex; gap: .75rem; padding: 0; margin: 0 0 2rem; list-style: none; flex-wrap: wrap; }
  ul.links a { display: block; padding: .7rem 1.4rem; border: 1px solid var(--line); border-radius: .4rem;
               color: var(--ink); text-decoration: none; font-weight: 600; }
  ul.links a:hover, ul.links a:focus-visible { border-color: var(--ink); }
  fieldset { border: 1px solid var(--line); border-radius: .5rem; padding: 1rem 1.1rem 1.2rem; margin: 0 0 1.25rem; }
  legend { padding: 0 .4rem; font-weight: 600; }
  label { display: block; margin: .5rem 0 0; color: var(--dim); font-size: .95rem; }
  input[type="number"] { width: 5rem; padding: .3rem .4rem; margin-top: .2rem; background: #0f0f11; color: var(--ink);
                         border: 1px solid var(--line); border-radius: .3rem; font: inherit; }
  textarea { display: block; width: 100%; box-sizing: border-box; margin-top: .2rem; padding: .5rem;
             background: #0f0f11; color: var(--ink); border: 1px solid var(--line); border-radius: .3rem; font: inherit; }
  button { padding: .7rem 1.6rem; border: 1px solid var(--ink); border-radius: .4rem; background: var(--ink);
           color: #111; font: inherit; font-weight: 700; cursor: pointer; }
  .saved { color: #8fd18f; font-weight: 600; margin: 0 0 1.25rem; }
</style>
</head>
<body>
<h1>Playtest</h1>
<p>Play both builds, then score each one from 1 to 10.</p>
${message ? `<p class="saved">${escapeHtml(message)}</p>` : ""}
<ul class="links">
  <li><a href="/a/" target="_blank" rel="noopener">Play build A</a></li>
  <li><a href="/b/" target="_blank" rel="noopener">Play build B</a></li>
</ul>
<form method="post" action="/score">
  ${scoreFieldset("a", "Build A", record.scores?.a)}
  ${scoreFieldset("b", "Build B", record.scores?.b)}
  <button type="submit">Save scores</button>
</form>
</body>
</html>
`;
}

function scoreFieldset(side, title, score) {
  return `<fieldset>
  <legend>${title}</legend>
  <label for="${side}-feel">Feel (1-10)</label>
  <input id="${side}-feel" type="number" name="${side}-feel" min="1" max="10" step="1" required
         value="${score?.feel ?? ""}">
  <label for="${side}-notes">Notes</label>
  <textarea id="${side}-notes" name="${side}-notes" rows="3">${escapeHtml(score?.notes ?? "")}</textarea>
</fieldset>`;
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

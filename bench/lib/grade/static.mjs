// A small static file server used twice: to serve a graded build to Playwright
// and to serve both builds of a pair from the playtest page.
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import path from "node:path";

const MIME = new Map(
  Object.entries({
    ".html": "text/html; charset=utf-8",
    ".htm": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".map": "application/json; charset=utf-8",
    ".txt": "text/plain; charset=utf-8",
    ".md": "text/plain; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".ico": "image/x-icon",
    ".webm": "video/webm",
    ".mp4": "video/mp4",
    ".wav": "audio/wav",
    ".mp3": "audio/mpeg",
    ".ogg": "audio/ogg",
    ".wasm": "application/wasm",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    ".ttf": "font/ttf",
    ".otf": "font/otf",
  }),
);

// Resolve a raw URL path inside rootDir. The path is decoded before it is
// resolved, so %2e%2e%2f cannot slip past the check.
export function resolveWithin(rootDir, rawPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return { ok: false };
  }
  if (decoded.includes("\0")) return { ok: false };
  const full = path.resolve(rootDir, `.${decoded.startsWith("/") ? decoded : `/${decoded}`}`);
  const rel = path.relative(rootDir, full);
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return { ok: false };
  return { ok: true, file: full };
}

export function mimeType(file) {
  return MIME.get(path.extname(file).toLowerCase()) ?? "application/octet-stream";
}

export function sendText(res, status, text, headers = {}) {
  const body = `${text}\n`;
  res.writeHead(status, {
    "content-type": "text/plain; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    ...headers,
  });
  res.end(body);
}

export function sendHtml(res, status, html, headers = {}) {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "content-length": Buffer.byteLength(html),
    "cache-control": "no-store",
    ...headers,
  });
  res.end(html);
}

// Serves rootDir for the request. rawPath is the URL path (still encoded); a
// directory resolves to its index.html.
export async function serveFileOrDir(rootDir, req, res, rawPath) {
  const resolved = resolveWithin(rootDir, rawPath);
  if (!resolved.ok) {
    sendText(res, 400, "bad path");
    return;
  }
  let file = resolved.file;
  let stat;
  try {
    stat = await fsp.stat(file);
  } catch {
    sendText(res, 404, "not found");
    return;
  }
  if (stat.isDirectory()) {
    file = path.join(file, "index.html");
    try {
      stat = await fsp.stat(file);
    } catch {
      sendText(res, 404, "not found");
      return;
    }
  }
  if (!stat.isFile()) {
    sendText(res, 404, "not found");
    return;
  }
  res.writeHead(200, {
    "content-type": mimeType(file),
    "content-length": stat.size,
    "cache-control": "no-store",
  });
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  const stream = fs.createReadStream(file);
  stream.on("error", () => res.destroy());
  stream.pipe(res);
}

// Serves rootDir on 127.0.0.1 port 0 (or the given port) and returns its URL.
export async function startStaticServer(rootDir, { port = 0, host = "127.0.0.1" } = {}) {
  const server = http.createServer((req, res) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      sendText(res, 405, "method not allowed");
      return;
    }
    serveFileOrDir(rootDir, req, res, rawPathOf(req)).catch((error) => {
      if (!res.headersSent) sendText(res, 500, `server error: ${error.message}`);
      else res.destroy();
    });
  });
  await listen(server, port, host);
  const { port: actualPort } = server.address();
  return {
    url: `http://${host}:${actualPort}/`,
    port: actualPort,
    server,
    close: () => closeServer(server),
  };
}

export function rawPathOf(req) {
  const url = req.url ?? "/";
  const cut = url.search(/[?#]/);
  return cut >= 0 ? url.slice(0, cut) : url;
}

export function listen(server, port, host = "127.0.0.1") {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
}

export function closeServer(server) {
  return new Promise((resolve) => {
    if (!server.listening) {
      resolve();
      return;
    }
    server.close(() => resolve());
  });
}

// Uploaded files for Opus messages. A browser reads a file, sends it as base64
// and gets back an Attachment; the server writes it under
//   ~/.foreman/attachments/<projectKey>/<id>-<safe name>
// and keeps an index per project, so an id still resolves after a restart.
//
// Files are only ever written here; nothing is read back to the browser.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import * as C from "../../src/core.js";
import type { Attachment, ProjectKey } from "../shared/types.ts";

export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
// base64 is 4 chars per 3 bytes, plus padding and a little JSON around it.
export const MAX_UPLOAD_BODY = Math.ceil((MAX_UPLOAD_BYTES * 4) / 3) + 4096;

const NAME_MAX = 80;
const ID_BYTES = 6; // 12 hex chars, the same shape as a project key

// Magic bytes of the image types the CLI accepts inline.
const IMAGE_MAGIC: { type: string; bytes: number[]; offset?: number }[] = [
  { type: "image/png", bytes: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] },
  { type: "image/jpeg", bytes: [0xff, 0xd8, 0xff] },
  { type: "image/gif", bytes: [0x47, 0x49, 0x46, 0x38] }, // GIF8
  { type: "image/webp", bytes: [0x57, 0x45, 0x42, 0x50], offset: 8 }, // "WEBP" after RIFF+size
];

export class UploadsError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "UploadsError";
    this.status = status;
  }
}

interface IndexEntry {
  id: string;
  name: string;   // the name the browser sent, cleaned
  type: string;
  size: number;
  file: string;   // file name inside the project folder
}

export interface Uploads {
  save(project: ProjectKey, name: string, type: string, data: string): Attachment;
  // The Attachments named by ids, in order; an unknown id or one from another
  // project is a 400.
  resolve(project: ProjectKey, ids: string[]): Attachment[];
  // One attachment by id, or null.
  get(project: ProjectKey, id: string): Attachment | null;
}

export interface UploadsOptions {
  home?: string; // foreman home; default C.HOME
}

// "dir/sub/a.png" -> "a.png"; anything outside a safe charset becomes "-".
export function safeName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? "";
  const cleaned = base
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-.]+/, "")
    .slice(0, NAME_MAX);
  return cleaned || "file";
}

// The image types the CLI accepts inline. The declared MIME type and the magic
// bytes have to agree: a text file renamed .png is not an image.
export function imageTypeOf(data: Buffer, declared: string): boolean {
  const magic = IMAGE_MAGIC.find((entry) => entry.type === declared);
  if (!magic) return false;
  const offset = magic.offset ?? 0;
  if (data.length < offset + magic.bytes.length) return false;
  return magic.bytes.every((byte, index) => data[offset + index] === byte);
}

// base64 in, bytes out. Anything that is not base64 is a 400; a decoded payload
// over the limit is a 413.
export function decodeUpload(data: string): Buffer {
  const text = data.trim();
  if (!text) throw new UploadsError(400, "data is required");
  const flat = text.replace(/\s+/g, "");
  if (flat.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(flat)) {
    throw new UploadsError(400, "data must be base64");
  }
  // Refuse oversized payloads before decoding them into memory.
  if ((flat.length * 3) / 4 > MAX_UPLOAD_BYTES + 3) {
    throw new UploadsError(413, "file is larger than 20 MB");
  }
  const bytes = Buffer.from(flat, "base64");
  if (bytes.length > MAX_UPLOAD_BYTES) throw new UploadsError(413, "file is larger than 20 MB");
  return bytes;
}

// A project key is 12 hex characters (core.projectKey). Anything else could
// name a path outside the attachments folder, so it is refused before any
// file is read or written.
const PROJECT_KEY = /^[0-9a-f]{12}$/;

function checkProject(project: string): void {
  if (!PROJECT_KEY.test(project)) throw new UploadsError(400, "bad project key");
}

export function createUploads(options: UploadsOptions = {}): Uploads {
  const root = path.join(path.resolve(options.home ?? C.HOME), "attachments");

  const projectDir = (project: ProjectKey): string => path.join(root, project);
  const indexFile = (project: ProjectKey): string => path.join(projectDir(project), "index.json");

  function readIndex(project: ProjectKey): Map<string, IndexEntry> {
    const entries = new Map<string, IndexEntry>();
    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(indexFile(project), "utf8"));
    } catch {
      return entries;
    }
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return entries;
    const list = (raw as { files?: unknown }).files;
    if (!Array.isArray(list)) return entries;
    for (const item of list) {
      if (typeof item !== "object" || item === null) continue;
      const rec = item as Record<string, unknown>;
      const id = typeof rec.id === "string" ? rec.id : "";
      const file = typeof rec.file === "string" ? rec.file : "";
      if (!id || !file) continue;
      entries.set(id, {
        id,
        name: typeof rec.name === "string" ? rec.name : file,
        type: typeof rec.type === "string" ? rec.type : "application/octet-stream",
        size: typeof rec.size === "number" ? rec.size : 0,
        file,
      });
    }
    return entries;
  }

  function writeIndex(project: ProjectKey, entries: Map<string, IndexEntry>): void {
    const list = [...entries.values()].sort((a, b) => a.id.localeCompare(b.id));
    fs.mkdirSync(projectDir(project), { recursive: true });
    const file = indexFile(project);
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ files: list }, null, 2));
    fs.renameSync(tmp, file);
  }

  function attachmentOf(project: ProjectKey, entry: IndexEntry): Attachment {
    return {
      id: entry.id,
      name: entry.name,
      type: entry.type,
      size: entry.size,
      path: path.join(projectDir(project), entry.file),
      isImage: imageTypeOf(readHead(path.join(projectDir(project), entry.file)), entry.type),
    };
  }

  return {
    save(project: ProjectKey, name: string, type: string, data: string): Attachment {
      checkProject(project);
      const bytes = decodeUpload(data);
      const clean = safeName(name);
      const id = crypto.randomBytes(ID_BYTES).toString("hex");
      const file = `${id}-${clean}`;
      fs.mkdirSync(projectDir(project), { recursive: true });
      fs.writeFileSync(path.join(projectDir(project), file), bytes);

      const entries = readIndex(project);
      const entry: IndexEntry = { id, name: clean, type, size: bytes.length, file };
      entries.set(id, entry);
      writeIndex(project, entries);
      return attachmentOf(project, entry);
    },

    get(project: ProjectKey, id: string): Attachment | null {
      checkProject(project);
      const entry = readIndex(project).get(id);
      return entry ? attachmentOf(project, entry) : null;
    },

    resolve(project: ProjectKey, ids: string[]): Attachment[] {
      checkProject(project);
      if (ids.length === 0) return [];
      const entries = readIndex(project);
      const list: Attachment[] = [];
      for (const id of ids) {
        const entry = entries.get(id);
        if (!entry) throw new UploadsError(400, `unknown attachment ${id}`);
        list.push(attachmentOf(project, entry));
      }
      return list;
    },
  };
}

// The first bytes of a file, for the magic test; an unreadable file is no image.
function readHead(file: string): Buffer {
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, "r");
    const buffer = Buffer.alloc(16);
    const read = fs.readSync(fd, buffer, 0, buffer.length, 0);
    return buffer.subarray(0, read);
  } catch {
    return Buffer.alloc(0);
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* already closed */
      }
    }
  }
}

// Uploads: base64 in, a file under the foreman home out, and an index so an id
// still resolves after a restart. No HTTP server is involved here.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createUploads, decodeUpload, imageTypeOf, MAX_UPLOAD_BYTES, safeName, UploadsError } from "./uploads.ts";

const KEY = "abcdef123456";
const OTHER = "123456abcdef";

const PNG = Buffer.from("89504e470d0a1a0a0000000d4948445200000001", "hex");
const JPEG = Buffer.from("ffd8ffe000104a464946", "hex");
const GIF = Buffer.from("GIF89a01000100", "latin1");
const WEBP = Buffer.from("52494646120000005745425056503820", "hex");

function home(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "foreman-uploads-"));
}

function withHome<T>(fn: (dir: string) => T): T {
  const dir = home();
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("a saved file lands under the project folder with a safe name", () => {
  withHome((dir) => {
    const uploads = createUploads({ home: dir });
    const attachment = uploads.save(KEY, "../../Screen Shot 1.PNG", "image/png", PNG.toString("base64"));

    assert.equal(attachment.name, "Screen-Shot-1.PNG");
    assert.equal(attachment.type, "image/png");
    assert.equal(attachment.size, PNG.length);
    assert.equal(attachment.isImage, true);
    assert.match(attachment.id, /^[0-9a-f]{12}$/);
    assert.equal(path.dirname(attachment.path), path.join(dir, "attachments", KEY));
    assert.equal(path.basename(attachment.path), `${attachment.id}-Screen-Shot-1.PNG`);
    assert.deepEqual(fs.readFileSync(attachment.path), PNG);
  });
});

test("ids resolve after a restart, and only inside their own project", () => {
  withHome((dir) => {
    const first = createUploads({ home: dir });
    const saved = first.save(KEY, "notes.pdf", "application/pdf", Buffer.from("%PDF-1.7\n").toString("base64"));

    const again = createUploads({ home: dir });
    const found = again.get(KEY, saved.id);
    assert.ok(found);
    assert.equal(found.path, saved.path);
    assert.equal(found.isImage, false);

    const resolved = again.resolve(KEY, [saved.id]);
    assert.equal(resolved.length, 1);
    assert.equal(resolved[0].name, "notes.pdf");

    assert.equal(again.get(OTHER, saved.id), null);
    assert.throws(() => again.resolve(OTHER, [saved.id]), UploadsError);
    assert.throws(() => again.resolve(KEY, ["nope"]), /unknown attachment/);
    assert.deepEqual(again.resolve(KEY, []), []);
  });
});

test("a project key with path parts is refused", () => {
  withHome((dir) => {
    const uploads = createUploads({ home: dir });
    assert.throws(() => uploads.save("../escape", "a.png", "image/png", PNG.toString("base64")), /bad project key/);
    assert.throws(() => uploads.save("not-a-key", "a.png", "image/png", PNG.toString("base64")), /bad project key/);
    assert.equal(fs.existsSync(path.join(dir, "attachments")), false, "nothing is written");

    // An index outside the attachments folder must never be read through a
    // key with path parts.
    fs.mkdirSync(path.join(dir, "escape"), { recursive: true });
    fs.writeFileSync(path.join(dir, "escape", "secret.txt"), "secret\n");
    fs.writeFileSync(
      path.join(dir, "escape", "index.json"),
      JSON.stringify({ files: [{ id: "abc", name: "secret.txt", type: "text/plain", size: 7, file: "secret.txt" }] }),
    );
    assert.throws(() => uploads.resolve("../escape", ["abc"]), /bad project key/);
    assert.throws(() => uploads.resolve("../escape", []), /bad project key/);
    assert.throws(() => uploads.get("../escape", "abc"), /bad project key/);
  });
});

test("isImage needs both a declared image type and the matching magic bytes", () => {
  assert.equal(imageTypeOf(PNG, "image/png"), true);
  assert.equal(imageTypeOf(JPEG, "image/jpeg"), true);
  assert.equal(imageTypeOf(GIF, "image/gif"), true);
  assert.equal(imageTypeOf(WEBP, "image/webp"), true);
  // The declared type is not enough: the bytes decide.
  assert.equal(imageTypeOf(Buffer.from("not an image"), "image/png"), false);
  assert.equal(imageTypeOf(PNG, "image/webp"), false);
  assert.equal(imageTypeOf(PNG, "application/octet-stream"), false);
  assert.equal(imageTypeOf(Buffer.alloc(0), "image/png"), false);

  withHome((dir) => {
    const uploads = createUploads({ home: dir });
    const fake = uploads.save(KEY, "fake.png", "image/png", Buffer.from("hello").toString("base64"));
    assert.equal(fake.isImage, false, "a png name over text bytes is not an image");
  });
});

test("base64 that is not base64 is a 400", () => {
  assert.throws(() => decodeUpload("not base64 !!"), /must be base64/);
  assert.throws(() => decodeUpload("abc"), /must be base64/);
  assert.throws(() => decodeUpload(""), /data is required/);
  assert.deepEqual(decodeUpload(PNG.toString("base64")), PNG, "line breaks are fine");
  assert.deepEqual(decodeUpload(`${PNG.toString("base64")}\n`), PNG);
});

test("over 20 MB decoded is a 413", () => {
  const limit = Buffer.alloc(MAX_UPLOAD_BYTES, 0x41);
  assert.equal(decodeUpload(limit.toString("base64")).length, MAX_UPLOAD_BYTES, "the limit itself passes");
  const over = Buffer.alloc(MAX_UPLOAD_BYTES + 1, 0x41);
  assert.throws(() => decodeUpload(over.toString("base64")), (error: unknown) => {
    assert.ok(error instanceof UploadsError);
    assert.equal(error.status, 413);
    return true;
  });

  withHome((dir) => {
    const uploads = createUploads({ home: dir });
    assert.throws(() => uploads.save(KEY, "big.bin", "application/octet-stream", over.toString("base64")), /20 MB/);
    assert.equal(fs.existsSync(path.join(dir, "attachments", KEY)), false, "nothing is written");
  });
});

test("safeName keeps a safe charset and never escapes the folder", () => {
  assert.equal(safeName("a.png"), "a.png");
  assert.equal(safeName("/tmp/dir/b c d.pdf"), "b-c-d.pdf");
  assert.equal(safeName("..\\..\\evil.sh"), "evil.sh");
  assert.equal(safeName(""), "file");
  assert.equal(safeName("///"), "file");
  assert.equal(safeName("...hidden"), "hidden");
  assert.equal(safeName("x".repeat(200) + ".png").length <= 80, true);
});

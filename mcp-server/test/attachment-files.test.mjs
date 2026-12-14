import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { UNA_ATTACHMENT_MAX_FILE_BYTES } from "@unafamily/una-sdk";
import {
  UnaAttachmentFolderError,
  readAttachmentFile,
  requirePlainFileName,
  resolveAttachmentDir,
  safeAttachmentFileName,
  writeAttachmentFile,
} from "../dist/attachmentFiles.js";

async function withFolders(run) {
  const root = await mkdtemp(join(tmpdir(), "una-attachments-"));
  const dir = join(root, "attachments");
  const outside = join(root, "outside");
  await mkdir(dir);
  await mkdir(outside);
  try {
    await run({ dir: await resolveAttachmentDir(dir), outside });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const isFolderError = (error) => error instanceof UnaAttachmentFolderError;

test("accepts only plain file names", () => {
  assert.equal(requirePlainFileName("swim schedule.pdf"), "swim schedule.pdf");
  for (const name of [
    "",
    ".",
    "..",
    "../secret.txt",
    "sub/file.pdf",
    "sub\\file.pdf",
    "/etc/passwd",
    "bad\0name",
    "x".repeat(121),
  ]) {
    assert.throws(() => requirePlainFileName(name), isFolderError, JSON.stringify(name));
  }
});

test("requires an existing absolute folder", async () => {
  await assert.rejects(resolveAttachmentDir("relative/dir"), isFolderError);
  await assert.rejects(resolveAttachmentDir(join(tmpdir(), "una-missing-folder-xyz")), isFolderError);
});

test("reads files inside the folder and refuses symlinks and oversized files", async () => {
  await withFolders(async ({ dir, outside }) => {
    await writeFile(join(dir, "menu.pdf"), "%PDF menu");
    assert.equal(
      new TextDecoder().decode(await readAttachmentFile(dir, "menu.pdf")),
      "%PDF menu",
    );

    await writeFile(join(outside, "secret.txt"), "private");
    await symlink(join(outside, "secret.txt"), join(dir, "link.txt"));
    await assert.rejects(readAttachmentFile(dir, "link.txt"), isFolderError);
    await assert.rejects(readAttachmentFile(dir, "../outside/secret.txt"), isFolderError);
    await assert.rejects(readAttachmentFile(dir, "missing.pdf"), isFolderError);

    await mkdir(join(dir, "folder"));
    await assert.rejects(readAttachmentFile(dir, "folder"), isFolderError);

    await writeFile(join(dir, "big.bin"), new Uint8Array(UNA_ATTACHMENT_MAX_FILE_BYTES - 15));
    await assert.rejects(
      readAttachmentFile(dir, "big.bin"),
      (error) => isFolderError(error) && error.message.includes("too large"),
    );
  });
});

test("writes new owner-only files and never overwrites or follows symlinks", async () => {
  await withFolders(async ({ dir, outside }) => {
    const path = await writeAttachmentFile(dir, "saved.pdf", new TextEncoder().encode("bytes"));
    assert.equal(path, join(dir, "saved.pdf"));
    assert.equal(await readFile(path, "utf8"), "bytes");
    assert.equal((await stat(path)).mode & 0o777, 0o600);

    await assert.rejects(
      writeAttachmentFile(dir, "saved.pdf", new Uint8Array([1])),
      (error) => isFolderError(error) && error.message.includes("already exists"),
    );
    assert.equal(await readFile(path, "utf8"), "bytes");

    await symlink(join(outside, "target.txt"), join(dir, "trap.txt"));
    await assert.rejects(writeAttachmentFile(dir, "trap.txt", new Uint8Array([1])), isFolderError);
    await assert.rejects(stat(join(outside, "target.txt")), { code: "ENOENT" });

    await assert.rejects(writeAttachmentFile(dir, "../outside/x.txt", new Uint8Array([1])), isFolderError);
  });
});

test("turns untrusted attachment names into safe file names", () => {
  assert.equal(safeAttachmentFileName("Swim schedule.pdf", "fallback"), "Swim schedule.pdf");
  assert.equal(safeAttachmentFileName("../../etc/passwd", "fallback"), "-..-etc-passwd");
  assert.equal(safeAttachmentFileName("..", "fallback"), "fallback");
  assert.equal(safeAttachmentFileName("   ", "fallback"), "fallback");
  assert.equal(safeAttachmentFileName(undefined, "fallback"), "fallback");
  assert.equal(safeAttachmentFileName("a\u0000b\nc", "fallback"), "a-b-c");
  const long = safeAttachmentFileName("x".repeat(500), "fallback");
  assert.equal(long.length, 120);
  assert.doesNotThrow(() => requirePlainFileName(long));
});

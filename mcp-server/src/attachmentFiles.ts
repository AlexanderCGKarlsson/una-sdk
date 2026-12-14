import { constants } from "node:fs";
import { open, realpath, stat, type FileHandle } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import { UNA_ATTACHMENT_MAX_FILE_BYTES } from "@unafamily/una-sdk";

const AES_GCM_TAG_BYTES = 16;
const MAX_FILE_NAME_LENGTH = 120;

// The attachment tools only read and write plain file names inside one folder
// the operator configures. Directories, `..`, absolute paths and symlinks are
// refused, so a tool call cannot reach other files on this machine.

export class UnaAttachmentFolderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnaAttachmentFolderError";
  }
}

export async function resolveAttachmentDir(dir: string): Promise<string> {
  if (!isAbsolute(dir)) {
    throw new UnaAttachmentFolderError("UNA_ATTACHMENT_DIR must be an absolute path.");
  }
  let resolved: string;
  try {
    resolved = await realpath(dir);
  } catch {
    throw new UnaAttachmentFolderError("UNA_ATTACHMENT_DIR does not exist.");
  }
  if (!(await stat(resolved)).isDirectory()) {
    throw new UnaAttachmentFolderError("UNA_ATTACHMENT_DIR is not a folder.");
  }
  return resolved;
}

export function requirePlainFileName(name: string): string {
  if (
    typeof name !== "string" ||
    name.length === 0 ||
    name.length > MAX_FILE_NAME_LENGTH ||
    name === "." ||
    name === ".." ||
    name.includes("/") ||
    name.includes("\\") ||
    name.includes("\0") ||
    basename(name) !== name
  ) {
    throw new UnaAttachmentFolderError(
      `fileName must be a plain file name of at most ${MAX_FILE_NAME_LENGTH} characters inside the attachment folder, without directories.`,
    );
  }
  return name;
}

/** Turns a decrypted (untrusted) display name or filename into a safe file name. */
export function safeAttachmentFileName(
  candidate: string | undefined,
  fallback: string,
): string {
  const cleaned = (candidate ?? "")
    .normalize("NFC")
    .replace(/[\u0000-\u001f\u007f/\\:]/g, "-")
    .replace(/^[.\s]+/, "")
    .trim()
    .slice(0, MAX_FILE_NAME_LENGTH);
  return cleaned.length > 0 ? cleaned : fallback;
}

export async function readAttachmentFile(
  dir: string,
  fileName: string,
): Promise<Uint8Array> {
  const path = join(dir, requirePlainFileName(fileName));
  let handle: FileHandle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    throw folderErrorFor(error, "read");
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      throw new UnaAttachmentFolderError("fileName is not a regular file.");
    }
    if (info.size + AES_GCM_TAG_BYTES > UNA_ATTACHMENT_MAX_FILE_BYTES) {
      throw new UnaAttachmentFolderError(
        `The file is too large. Encrypted attachments can be at most ${UNA_ATTACHMENT_MAX_FILE_BYTES} bytes.`,
      );
    }
    return new Uint8Array(await handle.readFile());
  } finally {
    await handle.close();
  }
}

/** Writes a new owner-only file. Never overwrites an existing file. */
export async function writeAttachmentFile(
  dir: string,
  fileName: string,
  bytes: Uint8Array,
): Promise<string> {
  const path = join(dir, requirePlainFileName(fileName));
  let handle: FileHandle;
  try {
    handle = await open(
      path,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
  } catch (error) {
    throw folderErrorFor(error, "write");
  }
  try {
    await handle.writeFile(bytes);
  } finally {
    await handle.close();
  }
  return path;
}

function folderErrorFor(error: unknown, action: "read" | "write") {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  switch (code) {
    case "ENOENT":
      return new UnaAttachmentFolderError("No file with that name in the attachment folder.");
    case "EEXIST":
      return new UnaAttachmentFolderError(
        "A file with that name already exists in the attachment folder. Pass a different fileName.",
      );
    case "ELOOP":
    case "EMLINK":
      return new UnaAttachmentFolderError("Symlinks are not allowed in the attachment folder.");
    default:
      return new UnaAttachmentFolderError(
        `The attachment file could not be ${action === "read" ? "read" : "written"}.`,
      );
  }
}

import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Db } from "./db.js";

export interface StoredFile {
  hash: string;
  name: string;
  mime: string;
  size: number;
}

// Anything else is served as a download: an uploaded HTML or SVG file rendered
// inline would run script with access to the logged-in session.
const INLINE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "video/mp4", "video/webm", "application/pdf"]);

export const isInlineType = (mime: string) => INLINE_TYPES.has(mime);

export class FileTooLargeError extends Error {}

const blobPath = (dataDir: string, hash: string) => join(dataDir, "files", hash.slice(0, 2), hash);

// The blob is fully on disk before its row commits, so no reference can point at a partial file.
export async function saveFile(db: Db, dataDir: string, input: Readable, name: string, mime: string): Promise<StoredFile> {
  const tmp = join(dataDir, "files", "tmp", randomUUID());
  mkdirSync(dirname(tmp), { recursive: true });
  const hasher = createHash("sha256");
  let size = 0;
  const counter = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      hasher.update(chunk);
      size += chunk.length;
      done(null, chunk);
    },
  });
  try {
    await pipeline(input, counter, createWriteStream(tmp));
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
  if ((input as Readable & { truncated?: boolean }).truncated) {
    rmSync(tmp, { force: true });
    throw new FileTooLargeError();
  }
  const hash = hasher.digest("hex");
  const finalPath = blobPath(dataDir, hash);
  mkdirSync(dirname(finalPath), { recursive: true });
  renameSync(tmp, finalPath);
  db.prepare("INSERT OR IGNORE INTO file (hash, name, mime, size, created_at) VALUES (?, ?, ?, ?, ?)").run(hash, name, mime, size, Date.now());
  return { hash, name, mime, size };
}

export function getFile(db: Db, hash: string): StoredFile | undefined {
  return db.prepare("SELECT hash, name, mime, size FROM file WHERE hash = ?").get(hash) as StoredFile | undefined;
}

export function openFile(dataDir: string, hash: string, range?: { start: number; end: number }): Readable | null {
  const path = blobPath(dataDir, hash);
  return existsSync(path) ? createReadStream(path, range) : null;
}

// One range only, which is all a video player asks for. Null means the header makes no sense for a file this size.
export function parseRange(header: string, size: number): { start: number; end: number } | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (match[1] === "" && match[2] === "")) return null;
  if (match[1] === "") {
    const last = Number(match[2]);
    return last > 0 && size > 0 ? { start: Math.max(0, size - last), end: size - 1 } : null;
  }
  const start = Number(match[1]);
  const end = match[2] === "" ? size - 1 : Math.min(Number(match[2]), size - 1);
  return start <= end ? { start, end } : null;
}

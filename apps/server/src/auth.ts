import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import type { Db } from "./db.js";

const scryptAsync = promisify(scrypt) as (password: string, salt: Buffer, keylen: number) => Promise<Buffer>;
const SESSION_MS = 30 * 24 * 60 * 60 * 1000;
export const SESSION_COOKIE = "homebase_session";
export const MIN_PASSWORD_LENGTH = 12;

export const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scryptAsync(password, salt, 64);
  return `${salt.toString("hex")}:${key.toString("hex")}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [salt, key] = stored.split(":") as [string, string];
  const actual = await scryptAsync(password, Buffer.from(salt, "hex"), 64);
  return timingSafeEqual(actual, Buffer.from(key, "hex"));
}

export function hasUser(db: Db): boolean {
  return db.prepare("SELECT 1 FROM user LIMIT 1").get() !== undefined;
}

export async function createUser(db: Db, email: string, password: string): Promise<string> {
  const id = randomUUID();
  const hash = await hashPassword(password);
  db.prepare("INSERT INTO user (id, email, password_hash, created_at) VALUES (?, ?, ?, ?)").run(id, email, hash, Date.now());
  return id;
}

// Returns false when no account has that email, so a typo can't look like a successful reset.
export async function setPassword(db: Db, email: string, password: string): Promise<boolean> {
  const hash = await hashPassword(password);
  return db.prepare("UPDATE user SET password_hash = ? WHERE email = ?").run(hash, email).changes > 0;
}

export function createSession(db: Db, userId: string): string {
  const token = randomBytes(32).toString("base64url");
  db.prepare("INSERT INTO session (token_hash, user_id, expires_at) VALUES (?, ?, ?)").run(hashToken(token), userId, Date.now() + SESSION_MS);
  return token;
}

export function sessionUser(db: Db, token: string | undefined): string | null {
  if (!token) return null;
  const row = db.prepare("SELECT user_id FROM session WHERE token_hash = ? AND expires_at > ?").get(hashToken(token), Date.now()) as
    | { user_id: string }
    | undefined;
  return row?.user_id ?? null;
}

export function deleteSession(db: Db, token: string): void {
  db.prepare("DELETE FROM session WHERE token_hash = ?").run(hashToken(token));
}

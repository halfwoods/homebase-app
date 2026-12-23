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
  // The desktop app's account has no password until one is set for other devices, and nothing matches that.
  if (!stored.includes(":")) return false;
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
  const user = db.prepare("SELECT id FROM user WHERE email = ?").get(email) as { id: string } | undefined;
  if (!user) return false;
  await setPasswordFor(db, user.id, password);
  return true;
}

// The desktop app's own account: whoever set it up first, or a new one with no password. Restoring a backup from a
// self-hosted copy brings its account along, and that one is used.
export const LOCAL_EMAIL = "you@this-computer.invalid";

export function ensureLocalUser(db: Db): string {
  const existing = db.prepare("SELECT id FROM user ORDER BY created_at, rowid LIMIT 1").get() as { id: string } | undefined;
  if (existing) return existing.id;
  const id = randomUUID();
  db.prepare("INSERT INTO user (id, email, password_hash, created_at) VALUES (?, ?, '', ?)").run(id, LOCAL_EMAIL, Date.now());
  return id;
}

export function onlyUser(db: Db): { id: string; password_hash: string } | undefined {
  const users = db.prepare("SELECT id, password_hash FROM user LIMIT 2").all() as { id: string; password_hash: string }[];
  return users.length === 1 ? users[0] : undefined;
}

export function hasPassword(db: Db, userId: string): boolean {
  const row = db.prepare("SELECT password_hash FROM user WHERE id = ?").get(userId) as { password_hash: string } | undefined;
  return row !== undefined && row.password_hash.includes(":");
}

// Signs out every device too, because a lost phone or a password someone else knows is why people change it.
export async function setPasswordFor(db: Db, userId: string, password: string): Promise<void> {
  const hash = await hashPassword(password);
  db.transaction(() => {
    db.prepare("UPDATE user SET password_hash = ? WHERE id = ?").run(hash, userId);
    db.prepare("DELETE FROM session WHERE user_id = ?").run(userId);
  })();
}

// A backup holds the password, sign-ins and tokens of its day. Bringing them back would undo a changed password, a
// sign-out or a revoked token, so who can get in stays as it was just before the restore. A backup from another copy,
// restored when moving to a new computer, shares no account with this one, and keeps its password and tokens.
export function keepAccess(db: Db, previousPath: string | null): void {
  if (!previousPath) {
    db.exec("DELETE FROM session");
    return;
  }
  db.prepare("ATTACH DATABASE ? AS previous").run(previousPath);
  try {
    db.transaction(() => {
      db.exec("DELETE FROM main.session");
      if (!db.prepare("SELECT 1 FROM main.user JOIN previous.user USING (id)").get()) return;
      db.exec(`
        UPDATE main.user SET password_hash = before.password_hash FROM previous.user AS before WHERE before.id = main.user.id;
        INSERT INTO main.session (token_hash, user_id, expires_at)
          SELECT token_hash, user_id, expires_at FROM previous.session WHERE user_id IN (SELECT id FROM main.user);
        DELETE FROM main.api_token;
        INSERT INTO main.api_token (id, name, scope, token_hash, created_at, last_used_at, revoked_at)
          SELECT id, name, scope, token_hash, created_at, last_used_at, revoked_at FROM previous.api_token;
      `);
    })();
  } finally {
    db.exec("DETACH DATABASE previous");
  }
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

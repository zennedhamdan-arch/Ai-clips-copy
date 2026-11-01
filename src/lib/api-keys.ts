import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { asc, eq } from "drizzle-orm";
import { db } from "@/db";
import { apiKeys, type ApiKeyRow } from "@/db/schema";
import { AppError } from "./errors";

/**
 * External API keys for the /api/v1 programmatic surface.
 *
 * Security model (kept deliberately small):
 *  - keys are `ck_` + 32 random bytes (base64url) — ~192 bits of entropy
 *  - the database stores ONLY a short display prefix + the SHA-256 hash, so a
 *    leaked database never exposes usable keys and logs can never print one
 *  - the full key is returned exactly once, at creation
 *  - disabled keys are rejected immediately (revoke is instant, no waiting)
 */

export const API_KEY_PREFIX = "ck_";

export type ApiKeyRecord = {
  id: string;
  name: string;
  keyPrefix: string;
  disabled: boolean;
  createdAt: Date;
  lastUsedAt: Date | null;
};

/* ------------------------------------------------------------------ */
/* Pure crypto core (no DB — unit-tested directly)                     */
/* ------------------------------------------------------------------ */

export function hashApiKey(key: string): string {
  return createHash("sha256").update(key, "utf8").digest("hex");
}

export function generateApiKey(): { key: string; prefix: string; hash: string } {
  const secret = randomBytes(32).toString("base64url");
  const key = `${API_KEY_PREFIX}${secret}`;
  return { key, prefix: `${API_KEY_PREFIX}${secret.slice(0, 8)}`, hash: hashApiKey(key) };
}

/**
 * Constant-time comparison of a presented key against one stored record.
 * The prefix narrows candidates (and makes keys identifiable in the UI); the
 * hash comparison is what authenticates.
 */
export function verifyKeyAgainstRecord(
  presented: string,
  record: { keyPrefix: string; keyHash: string },
): boolean {
  if (typeof presented !== "string" || presented.length < record.keyPrefix.length) return false;
  if (!presented.startsWith(record.keyPrefix)) return false;
  const candidate = Buffer.from(hashApiKey(presented), "hex");
  const stored = Buffer.from(record.keyHash, "hex");
  return candidate.length === stored.length && timingSafeEqual(candidate, stored);
}

/** Extract a Bearer token from an Authorization header (null when absent/malformed). */
export function parseBearerToken(header: string | null): string | null {
  if (!header) return null;
  const match = header.trim().match(/^Bearer\s+(.+)$/i);
  const token = match?.[1]?.trim();
  // Real keys are 46 chars; reject anything obviously not a key without
  // doing any hash work.
  return token && token.length >= 24 && token.length <= 256 ? token : null;
}

/* ------------------------------------------------------------------ */
/* Database operations                                                 */
/* ------------------------------------------------------------------ */

function toRecord(row: ApiKeyRow): ApiKeyRecord {
  return {
    id: row.id,
    name: row.name,
    keyPrefix: row.keyPrefix,
    disabled: row.disabled,
    createdAt: row.createdAt,
    lastUsedAt: row.lastUsedAt,
  };
}

export async function createApiKey(name: string): Promise<{ key: string } & ApiKeyRecord> {
  const trimmed = name.trim().slice(0, 60);
  if (!trimmed) throw new AppError("bad_request", "Give the API key a name.", { status: 400 });
  const generated = generateApiKey();
  const id = `key_${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`;
  const [row] = await db
    .insert(apiKeys)
    .values({ id, name: trimmed, keyPrefix: generated.prefix, keyHash: generated.hash })
    .returning();
  return { key: generated.key, ...toRecord(row) };
}

export async function listApiKeys(): Promise<ApiKeyRecord[]> {
  const rows = await db.select().from(apiKeys).orderBy(asc(apiKeys.createdAt));
  return rows.map(toRecord);
}

/** Revoke: a disabled key is rejected on its next request. */
export async function disableApiKey(id: string): Promise<boolean> {
  const [row] = await db
    .update(apiKeys)
    .set({ disabled: true })
    .where(eq(apiKeys.id, id))
    .returning({ id: apiKeys.id });
  return Boolean(row);
}

/** Best-effort last-used stamp (never fails a request). */
export async function touchApiKey(id: string): Promise<void> {
  await db
    .update(apiKeys)
    .set({ lastUsedAt: new Date() })
    .where(eq(apiKeys.id, id))
    .catch(() => undefined);
}

/**
 * Authenticate a /api/v1 request via `Authorization: Bearer ck_…`.
 * Throws a 401 AppError on any failure.
 */
export async function authenticateApiKey(request: Request): Promise<ApiKeyRecord> {
  const token = parseBearerToken(request.headers.get("authorization"));
  if (!token) {
    throw new AppError("not_found", "Missing API key. Send `Authorization: Bearer ck_…`.", { status: 401 });
  }
  const rows = await db.select().from(apiKeys);
  const match = rows.find((row) => !row.disabled && verifyKeyAgainstRecord(token, row));
  if (!match) {
    throw new AppError("not_found", "Invalid or revoked API key.", { status: 401 });
  }
  void touchApiKey(match.id);
  return toRecord(match);
}

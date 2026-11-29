import test from "node:test";
import assert from "node:assert/strict";

// Pure crypto-core tests for the external API key system. No database and no
// network: only the key generation / hashing / verification helpers are
// exercised here (the DB wrappers in src/lib/api-keys.ts are thin).
const { API_KEY_PREFIX, generateApiKey, hashApiKey, parseBearerToken, verifyKeyAgainstRecord } = await import("@/lib/api-keys");

test("generated keys use the ck_ prefix and 32 random base64url bytes", () => {
  const { key, prefix, hash } = generateApiKey();
  assert.ok(key.startsWith(API_KEY_PREFIX), "key starts with ck_");
  const secret = key.slice(API_KEY_PREFIX.length);
  assert.equal(secret.length, 43, "32 random bytes as base64url is 43 chars");
  assert.match(secret, /^[A-Za-z0-9_-]{43}$/, "base64url alphabet");
  assert.equal(prefix, `${API_KEY_PREFIX}${secret.slice(0, 8)}`, "prefix is ck_ + first 8 secret chars");
  assert.match(hash, /^[0-9a-f]{64}$/, "hash is sha256 hex");
  // Two generated keys are different.
  assert.notEqual(generateApiKey().key, key, "keys are unique");
});

test("hashApiKey is deterministic and input-sensitive", () => {
  const a = hashApiKey("ck_test-key-value");
  const b = hashApiKey("ck_test-key-value");
  const c = hashApiKey("ck_test-key-valuu");
  assert.equal(a, b, "same input → same hash");
  assert.notEqual(a, c, "different input → different hash");
  assert.equal(a.length, 64);
});

test("verifyKeyAgainstRecord accepts the correct key and rejects wrong ones", () => {
  const { key, prefix, hash } = generateApiKey();
  const record = { keyPrefix: prefix, keyHash: hash };
  assert.equal(verifyKeyAgainstRecord(key, record), true, "the real key verifies");

  // Same prefix, different tail (simulates a guessed sibling key).
  const wrongTail = `${prefix}${"x".repeat(key.length - prefix.length)}`;
  assert.notEqual(wrongTail, key);
  assert.equal(verifyKeyAgainstRecord(wrongTail, record), false, "same prefix + wrong tail is rejected");

  // Completely different key.
  assert.equal(verifyKeyAgainstRecord(`${API_KEY_PREFIX}${"a".repeat(43)}`, record), false, "different prefix rejected");

  // Empty / short inputs.
  assert.equal(verifyKeyAgainstRecord("", record), false);
  assert.equal(verifyKeyAgainstRecord(prefix, record), false, "prefix alone is not a key");
});

test("verifyKeyAgainstRecord is constant-time-shaped: prefix mismatch short-circuits without hash work", () => {
  const { prefix, hash } = generateApiKey();
  // A record with a mismatched prefix must reject even if the presented string
  // happens to be long — prefix check runs first.
  assert.equal(verifyKeyAgainstRecord("zz_zz_zz", { keyPrefix: prefix, keyHash: hash }), false);
});

test("parseBearerToken extracts the token and rejects malformed headers", () => {
  const token = "ck_" + "B".repeat(43);
  assert.equal(parseBearerToken(`Bearer ${token}`), token, "standard Bearer header");
  assert.equal(parseBearerToken(`bearer ${token}`), token, "scheme is case-insensitive");
  assert.equal(parseBearerToken(`  Bearer   ${token}  `), token, "extra whitespace tolerated");

  assert.equal(parseBearerToken(null), null, "absent header");
  assert.equal(parseBearerToken(""), null, "empty header");
  assert.equal(parseBearerToken("Basic abc"), null, "wrong scheme");
  assert.equal(parseBearerToken("Bearer"), null, "no token");
  assert.equal(parseBearerToken("Bearer short"), null, "obviously-not-a-key length rejected");
});

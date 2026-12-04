/**
 * crypto-secrets.test.ts — at-rest secret encryption (src/crypto-secrets.ts).
 *
 * Locks down: AES-256-GCM round-trip, semantic security (fresh IV per encrypt),
 * TAMPER detection (a flipped byte throws, never returns bad plaintext), the
 * 32-byte key guard, and the `RELAY_SECRETS_KEY` parser (64-hex, base64,
 * base64url; wrong lengths rejected) + the dev-fallback flag.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";

import {
  SecretsCrypto,
  decryptSecrets,
  loadSecretsKey,
  parseSecretsKeyMaterial,
  SECRETS_KEY_ENV,
} from "../src/crypto-secrets.js";

/** A fixed 32-byte key so blobs are reproducible within a test. */
const KEY = Buffer.alloc(32, 7);

test("SecretsCrypto: encrypt → decrypt round-trips (incl. unicode + empty)", () => {
  const crypto = new SecretsCrypto(KEY);
  for (const plaintext of ["", "sk-live-abc123", "秘密🔐 with spaces", "a".repeat(4096)]) {
    assert.equal(crypto.decrypt(crypto.encrypt(plaintext)), plaintext);
  }
});

test("SecretsCrypto: same plaintext encrypts to DIFFERENT blobs (fresh IV)", () => {
  const crypto = new SecretsCrypto(KEY);
  const a = crypto.encrypt("same");
  const b = crypto.encrypt("same");
  assert.notEqual(a, b, "a random IV per call → distinct ciphertexts");
  assert.equal(crypto.decrypt(a), "same");
  assert.equal(crypto.decrypt(b), "same");
});

test("SecretsCrypto: a tampered blob THROWS (auth tag check)", () => {
  const crypto = new SecretsCrypto(KEY);
  const blob = crypto.encrypt("do-not-tamper");
  const buf = Buffer.from(blob, "base64");
  buf[buf.length - 1] ^= 0x01; // flip a ciphertext bit
  assert.throws(() => crypto.decrypt(buf.toString("base64")));
  // A truncated blob is rejected too.
  assert.throws(() => crypto.decrypt("AAAA"));
});

test("SecretsCrypto: a wrong key cannot decrypt", () => {
  const blob = new SecretsCrypto(KEY).encrypt("cross-key");
  const other = new SecretsCrypto(Buffer.alloc(32, 9));
  assert.throws(() => other.decrypt(blob));
});

test("SecretsCrypto: constructor rejects a non-32-byte key", () => {
  assert.throws(() => new SecretsCrypto(Buffer.alloc(16)));
  assert.throws(() => new SecretsCrypto(Buffer.alloc(64)));
});

test("parseSecretsKeyMaterial: accepts 64-hex, base64, base64url; rejects bad lengths", () => {
  const raw = randomBytes(32);
  const hex = raw.toString("hex");
  const b64 = raw.toString("base64");
  const b64url = raw.toString("base64url");

  assert.ok(parseSecretsKeyMaterial(hex).equals(raw), "64-hex");
  assert.ok(parseSecretsKeyMaterial(b64).equals(raw), "base64");
  assert.ok(parseSecretsKeyMaterial(b64url).equals(raw), "base64url");

  // Wrong decoded length is rejected.
  assert.throws(() => parseSecretsKeyMaterial(randomBytes(16).toString("base64")));
  assert.throws(() => parseSecretsKeyMaterial("not-a-key"));
});

test("decryptSecrets (SEC-10): skips undecryptable entries, keeps the good ones, never throws", () => {
  const crypto = new SecretsCrypto(KEY);
  const otherKey = new SecretsCrypto(Buffer.alloc(32, 9));

  // Two good secrets under KEY; one written under a DIFFERENT key (simulates a
  // key rotation without re-encrypt) that KEY cannot authenticate; one corrupt.
  const entries = [
    { name: "GOOD_A", ciphertext: crypto.encrypt("value-a") },
    { name: "STALE", ciphertext: otherKey.encrypt("orphaned") },
    { name: "GOOD_B", ciphertext: crypto.encrypt("value-b") },
    { name: "CORRUPT", ciphertext: "not-a-valid-blob" },
  ];

  const skipped: string[] = [];
  const out = decryptSecrets(entries, crypto, (name) => skipped.push(name));

  // The good secrets decrypt…
  assert.deepEqual(out, { GOOD_A: "value-a", GOOD_B: "value-b" });
  // …the undecryptable ones are reported by NAME and omitted (no throw).
  assert.deepEqual(skipped.sort(), ["CORRUPT", "STALE"]);
});

test("decryptSecrets (SEC-10): an all-undecryptable set yields {} (project stays driveable)", () => {
  const crypto = new SecretsCrypto(KEY);
  const otherKey = new SecretsCrypto(Buffer.alloc(32, 3));
  const entries = [{ name: "ONLY", ciphertext: otherKey.encrypt("x") }];
  const skipped: string[] = [];
  const out = decryptSecrets(entries, crypto, (name) => skipped.push(name));
  assert.deepEqual(out, {}, "no throw; empty map so the command omits secrets");
  assert.deepEqual(skipped, ["ONLY"]);
});

test("loadSecretsKey: env var → real key (not dev); unset → deterministic dev key", () => {
  const raw = randomBytes(32);
  const fromEnv = loadSecretsKey({ [SECRETS_KEY_ENV]: raw.toString("hex") });
  assert.equal(fromEnv.isDevDefault, false);
  assert.ok(fromEnv.key.equals(raw));

  // Unset → dev fallback (warns), deterministic across calls, still 32 bytes.
  const dev1 = loadSecretsKey({});
  const dev2 = loadSecretsKey({});
  assert.equal(dev1.isDevDefault, true);
  assert.equal(dev1.key.length, 32);
  assert.ok(dev1.key.equals(dev2.key), "dev key is deterministic");
});

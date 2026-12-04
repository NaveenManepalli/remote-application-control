/**
 * crypto-secrets.ts — AT-REST encryption for project SECRETS.
 *
 * Secrets (API keys, tokens, DB URLs a runner needs injected into a command's
 * environment) must never be stored in plaintext and must never be logged. This
 * module provides:
 *
 *   • {@link SecretsCrypto} — authenticated symmetric encryption over
 *     `node:crypto` AES-256-GCM. Each {@link SecretsCrypto.encrypt} produces a
 *     SELF-CONTAINED base64 blob (`iv | tag | ciphertext`) that carries
 *     everything {@link SecretsCrypto.decrypt} needs. A tampered blob (any bit of
 *     iv / tag / ciphertext flipped) fails the GCM auth check and THROWS — a
 *     silent wrong-plaintext is impossible.
 *   • {@link loadSecretsKey} — resolve the 32-byte master key from
 *     `RELAY_SECRETS_KEY` (64-hex OR base64 of 32 bytes). When the env var is
 *     unset it derives a DETERMINISTIC dev-only key and warns loudly, mirroring
 *     the admin-token dev fallback in `config.ts`.
 *
 * Security invariants:
 *   • Plaintext secrets are NEVER logged (this module logs only that a dev key is
 *     in use — never the key bytes, never any secret).
 *   • The key never leaves process memory; only ciphertext blobs are persisted.
 */

import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

/** AES-256 requires a 32-byte key. */
export const SECRETS_KEY_BYTES = 32;

/** GCM's standard 96-bit (12-byte) nonce. Fresh per-encrypt (CSPRNG). */
const IV_BYTES = 12;

/** GCM authentication tag length (128-bit). */
const TAG_BYTES = 16;

/**
 * Authenticated at-rest encryption for secret strings, AES-256-GCM.
 *
 * ```ts
 * const crypto = new SecretsCrypto(config.secretsKey);
 * const blob = crypto.encrypt("sk-live-abc123");  // opaque base64
 * const back = crypto.decrypt(blob);              // "sk-live-abc123"
 * ```
 *
 * The output blob is `base64( iv[12] | tag[16] | ciphertext )` — self-contained,
 * so decryption needs only the same key (no external IV/tag bookkeeping).
 */
export class SecretsCrypto {
  private readonly key: Buffer;

  /** @param key EXACTLY 32 bytes (AES-256). Throws otherwise. */
  constructor(key: Buffer) {
    if (key.length !== SECRETS_KEY_BYTES) {
      throw new Error(
        `SecretsCrypto: key must be ${SECRETS_KEY_BYTES} bytes, got ${key.length}`,
      );
    }
    // Copy so an external mutation of the caller's buffer can't alter our key.
    this.key = Buffer.from(key);
  }

  /**
   * Encrypt `plaintext` → a self-contained base64 blob (`iv | tag | ciphertext`).
   * A fresh random IV is used per call, so encrypting the same plaintext twice
   * yields different blobs (semantic security). Never logs the plaintext.
   */
  encrypt(plaintext: string): string {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    const ciphertext = Buffer.concat([
      cipher.update(plaintext, "utf8"),
      cipher.final(),
    ]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([iv, tag, ciphertext]).toString("base64");
  }

  /**
   * Decrypt a blob produced by {@link encrypt} back to the UTF-8 plaintext.
   * THROWS on any tamper (bad tag), truncation, or a wrong key — GCM verifies
   * integrity before returning, so a corrupt blob can never yield silent garbage.
   */
  decrypt(blob: string): string {
    const buf = Buffer.from(blob, "base64");
    if (buf.length < IV_BYTES + TAG_BYTES) {
      throw new Error("SecretsCrypto: ciphertext blob is too short / malformed");
    }
    const iv = buf.subarray(0, IV_BYTES);
    const tag = buf.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
    const ciphertext = buf.subarray(IV_BYTES + TAG_BYTES);
    const decipher = createDecipheriv("aes-256-gcm", this.key, iv);
    decipher.setAuthTag(tag);
    // .final() throws "Unsupported state or unable to authenticate data" on a
    // failed tag check — surfaced to the caller rather than returning bad data.
    const plaintext = Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]);
    return plaintext.toString("utf8");
  }
}

/* -------------------------------------------------------------------------- */
/*  Fault-isolated bulk decrypt (SEC-10)                                      */
/* -------------------------------------------------------------------------- */

/** One stored secret row: its NAME and its at-rest ciphertext blob. */
export interface StoredSecret {
  name: string;
  ciphertext: string;
}

/**
 * Decrypt a list of stored secret ciphertexts into a `{ name: value }` map,
 * **isolating per-secret failures** (SEC-10). An entry whose blob can't be
 * authenticated — e.g. a stale secret left behind after a `RELAY_SECRETS_KEY`
 * rotation without re-encrypt (SEC-7), or a corrupted row — is **skipped**: its
 * NAME is passed to `onUndecryptable` (never its value or ciphertext) and the
 * remaining, good secrets are still returned.
 *
 * Rationale: a single undecryptable secret must NOT hard-fail every command for
 * a project (which is what a throwing bulk-decrypt caused). The run proceeds with
 * whatever decrypted; a tool that truly needs the skipped secret fails visibly on
 * its own, but the project stays driveable.
 *
 * Never logs or returns any plaintext or ciphertext; only names flow to the
 * callback.
 */
export function decryptSecrets(
  entries: ReadonlyArray<StoredSecret>,
  crypto: SecretsCrypto,
  onUndecryptable?: (name: string) => void,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of entries) {
    try {
      out[entry.name] = crypto.decrypt(entry.ciphertext);
    } catch {
      // Swallow the crypto throw — never surface the raw GCM error, never the
      // ciphertext. Report the NAME so the operator can re-set that one secret.
      onUndecryptable?.(entry.name);
    }
  }
  return out;
}

/* -------------------------------------------------------------------------- */
/*  Key loading / derivation                                                  */
/* -------------------------------------------------------------------------- */

/** Env var carrying the master secrets key (64-hex OR base64 of 32 bytes). */
export const SECRETS_KEY_ENV = "RELAY_SECRETS_KEY";

/** The resolved key plus whether it was the (insecure) dev fallback. */
export interface LoadedSecretsKey {
  /** The 32-byte AES-256 master key. */
  key: Buffer;
  /**
   * `true` when {@link SECRETS_KEY_ENV} was unset and a DETERMINISTIC dev-only
   * key was derived instead. Production MUST set the env var; surfaced so the
   * boot path can warn (mirrors `adminTokenIsDevDefault`).
   */
  isDevDefault: boolean;
}

/** Matches EXACTLY 64 hex chars (a 32-byte key written in hex). */
const HEX_64 = /^[0-9a-fA-F]{64}$/;

/**
 * Parse user-supplied key material into a 32-byte Buffer. Accepts:
 *   • 64 hex characters (checked FIRST — hex is also valid base64 alphabet), or
 *   • base64 / base64url of exactly 32 bytes.
 * Throws a clear error when the decoded length is not 32 bytes.
 */
export function parseSecretsKeyMaterial(raw: string): Buffer {
  const trimmed = raw.trim();
  if (HEX_64.test(trimmed)) {
    return Buffer.from(trimmed, "hex");
  }
  // Normalise base64url → base64 so either spelling decodes.
  const normalised = trimmed.replace(/-/g, "+").replace(/_/g, "/");
  const buf = Buffer.from(normalised, "base64");
  if (buf.length !== SECRETS_KEY_BYTES) {
    throw new Error(
      `${SECRETS_KEY_ENV} must be 64 hex chars or base64 of ${SECRETS_KEY_BYTES} bytes ` +
        `(decoded ${buf.length} bytes)`,
    );
  }
  return buf;
}

/**
 * Derive a DETERMINISTIC dev-only 32-byte key. Deterministic so secrets written
 * in one dev session still decrypt in the next (no key rotation churn locally),
 * but obviously NOT a secret — the seed is public in this source. Never use
 * outside local development.
 */
function deriveDevSecretsKey(): Buffer {
  const seed = "rac-control-relay::dev-secrets::not-a-secret::override-in-prod";
  return createHash("sha256").update(seed, "utf8").digest();
}

/**
 * Resolve the master secrets key from the environment.
 *
 * Reads {@link SECRETS_KEY_ENV}: when present it is parsed via
 * {@link parseSecretsKeyMaterial}; when absent a deterministic dev-only key is
 * derived and a one-line WARNING is printed (production MUST set the env var).
 * Never logs the key bytes.
 */
export function loadSecretsKey(
  env: NodeJS.ProcessEnv = process.env,
): LoadedSecretsKey {
  const raw = env[SECRETS_KEY_ENV]?.trim();
  if (raw !== undefined && raw.length > 0) {
    return { key: parseSecretsKeyMaterial(raw), isDevDefault: false };
  }
  console.warn(
    `[control-relay] WARNING: ${SECRETS_KEY_ENV} is not set — using a ` +
      "DETERMINISTIC dev-only secrets key. Stored secrets are NOT secure. " +
      `Set ${SECRETS_KEY_ENV} (64 hex chars or base64 of 32 bytes) before deploying.`,
  );
  return { key: deriveDevSecretsKey(), isDevDefault: true };
}

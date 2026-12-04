/**
 * secrets.test.ts — the SECRETS VAULT end-to-end: at-rest encryption
 * ({@link SecretsCrypto}, src/crypto-secrets.ts) crossed with the storage layer
 * that persists it ({@link SqliteStorage}, src/db.ts).
 *
 * Where `crypto-secrets.test.ts` locks down the cipher in isolation and
 * `storage.test.ts` locks down the secret ROW mechanics with opaque blobs, THIS
 * suite proves the two compose into a vault whose invariant is: a client's
 * plaintext value is encrypted server-side, and ONLY the ciphertext ever reaches
 * (or leaves) storage.
 *
 * What is locked down here:
 *   - SecretsCrypto encrypt → decrypt round-trips,
 *   - a TAMPERED blob fails to decrypt (never returns bad plaintext),
 *   - `createSecret` stores CIPHERTEXT: the persisted value differs from the
 *     plaintext, yet decrypts back to it,
 *   - `listSecretsMeta` returns NAMES + provenance but NEVER a value/ciphertext,
 *   - `getSecretsCiphertext` returns the ciphertext (server-side injection path),
 *   - `deleteSecret` removes a secret (true once, false thereafter).
 *
 * Each test opens a fresh `":memory:"` SqliteStorage (isolated) and closes it in
 * a `finally`.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { SqliteStorage } from "../src/db.js";
import { SecretsCrypto } from "../src/crypto-secrets.js";

/* -------------------------------------------------------------------------- */
/*  Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

/** A fixed 32-byte AES-256 key so blobs are reproducible within a test. */
const KEY = Buffer.alloc(32, 0x2a);

/** A fresh, isolated in-memory store. Close it in a `finally`. */
function memStore(): SqliteStorage {
  return new SqliteStorage(":memory:");
}

const iso = (): string => new Date("2026-07-04T16:00:00.000Z").toISOString();

/**
 * Seed a runner + project so FK-bound secrets can be written (the `secrets`
 * table has a FOREIGN KEY on `project_id`, and `foreign_keys` is ON). Returns
 * the project id.
 */
async function seedProject(
  store: SqliteStorage,
  projectId = "proj-1",
): Promise<string> {
  await store.upsertRunner({
    id: "runner-1",
    name: "runner-1",
    tokenHash: store.hashToken("runner-token"),
    enrolledAt: iso(),
    lastSeen: iso(),
  });
  await store.upsertProject({
    id: projectId,
    runnerId: "runner-1",
    name: "P1",
    path: "/p1",
    status: "idle",
    createdAt: iso(),
  });
  return projectId;
}

/* -------------------------------------------------------------------------- */
/*  SecretsCrypto — round-trip + tamper                                        */
/* -------------------------------------------------------------------------- */

test("SecretsCrypto: encrypt → decrypt round-trips (the vault's cipher)", () => {
  const crypto = new SecretsCrypto(KEY);
  for (const plaintext of ["sk-live-abc123", "", "postgres://u:p@h:5432/db"]) {
    const blob = crypto.encrypt(plaintext);
    assert.notEqual(blob, plaintext, "the blob is not the plaintext");
    assert.equal(crypto.decrypt(blob), plaintext, "decrypt recovers the plaintext");
  }
});

test("SecretsCrypto: a TAMPERED blob fails to decrypt (never silent garbage)", () => {
  const crypto = new SecretsCrypto(KEY);
  const blob = crypto.encrypt("do-not-tamper");
  const buf = Buffer.from(blob, "base64");
  buf[buf.length - 1] ^= 0x01; // flip one ciphertext bit → GCM tag check fails
  assert.throws(() => crypto.decrypt(buf.toString("base64")));
});

/* -------------------------------------------------------------------------- */
/*  Storage vault — ciphertext at rest, names-only metadata, delete           */
/* -------------------------------------------------------------------------- */

test("createSecret stores CIPHERTEXT: the persisted value is not the plaintext, yet decrypts back", async () => {
  const store = memStore();
  const crypto = new SecretsCrypto(KEY);
  try {
    const projectId = await seedProject(store);

    const plaintext = "sk-live-super-secret";
    const ciphertext = crypto.encrypt(plaintext);
    await store.createSecret({
      id: "sec-1",
      projectId,
      name: "API_KEY",
      ciphertext,
      createdBy: "user-1",
    });

    // The stored value is the CIPHERTEXT, never the plaintext.
    const stored = await store.getSecretsCiphertext(projectId);
    assert.equal(stored.length, 1);
    assert.equal(stored[0].name, "API_KEY");
    assert.notEqual(stored[0].ciphertext, plaintext, "stored value != plaintext");
    // The plaintext must not appear anywhere in the persisted blob.
    assert.ok(
      !stored[0].ciphertext.includes(plaintext),
      "the plaintext never leaks into the stored ciphertext",
    );
    // And it decrypts back to the original (server-side injection path).
    assert.equal(crypto.decrypt(stored[0].ciphertext), plaintext);
  } finally {
    await store.close();
  }
});

test("listSecretsMeta returns NAMES + provenance but NEVER the value/ciphertext", async () => {
  const store = memStore();
  const crypto = new SecretsCrypto(KEY);
  try {
    const projectId = await seedProject(store);

    await store.createSecret({
      id: "sec-a",
      projectId,
      name: "API_KEY",
      ciphertext: crypto.encrypt("value-a"),
      createdBy: "user-1",
    });
    await store.createSecret({
      id: "sec-b",
      projectId,
      name: "DB_URL",
      ciphertext: crypto.encrypt("value-b"),
    });

    const meta = await store.listSecretsMeta(projectId);
    // Names + provenance are returned, ordered by name.
    assert.deepEqual(meta.map((m) => m.name), ["API_KEY", "DB_URL"]);
    assert.equal(meta[0].createdBy, "user-1");
    assert.equal(meta[1].createdBy, undefined);

    // No entry carries a value or a ciphertext field (safe to hand to clients).
    for (const m of meta) {
      const asRecord = m as unknown as Record<string, unknown>;
      assert.equal(asRecord.ciphertext, undefined, "no ciphertext in metadata");
      assert.equal(asRecord.value, undefined, "no value in metadata");
    }
  } finally {
    await store.close();
  }
});

test("getSecretsCiphertext returns ciphertext (upsert replaces, no duplicate)", async () => {
  const store = memStore();
  const crypto = new SecretsCrypto(KEY);
  try {
    const projectId = await seedProject(store);

    await store.createSecret({
      id: "sec-1",
      projectId,
      name: "API_KEY",
      ciphertext: crypto.encrypt("v1"),
    });
    // Server-side ciphertext read decrypts to the first value.
    const first = await store.getSecretsCiphertext(projectId);
    assert.equal(crypto.decrypt(first[0].ciphertext), "v1");

    // Upsert on (projectId, name) refreshes the ciphertext without duplicating.
    await store.createSecret({
      id: "sec-1b",
      projectId,
      name: "API_KEY",
      ciphertext: crypto.encrypt("v2"),
    });
    const second = await store.getSecretsCiphertext(projectId);
    assert.equal(second.length, 1, "upsert did not add a duplicate row");
    assert.equal(crypto.decrypt(second[0].ciphertext), "v2", "ciphertext refreshed");
  } finally {
    await store.close();
  }
});

test("deleteSecret removes a secret (true once, false thereafter)", async () => {
  const store = memStore();
  const crypto = new SecretsCrypto(KEY);
  try {
    const projectId = await seedProject(store);

    await store.createSecret({
      id: "sec-1",
      projectId,
      name: "API_KEY",
      ciphertext: crypto.encrypt("v1"),
    });
    await store.createSecret({
      id: "sec-2",
      projectId,
      name: "DB_URL",
      ciphertext: crypto.encrypt("v2"),
    });

    // First delete removes the row; a repeat delete is a no-op.
    assert.equal(await store.deleteSecret(projectId, "API_KEY"), true);
    assert.equal(await store.deleteSecret(projectId, "API_KEY"), false);
    // Deleting an unknown secret is false too.
    assert.equal(await store.deleteSecret(projectId, "NOPE"), false);

    // Only the surviving secret remains.
    assert.deepEqual(
      (await store.listSecretsMeta(projectId)).map((m) => m.name),
      ["DB_URL"],
    );
    assert.equal((await store.getSecretsCiphertext(projectId)).length, 1);
  } finally {
    await store.close();
  }
});

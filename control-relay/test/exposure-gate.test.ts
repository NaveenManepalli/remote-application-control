/**
 * exposure-gate.test.ts — {@link assertSafeToServe} + {@link isLoopbackHost}.
 *
 * The gate refuses to bind a ROUTABLE (non-loopback) host with an insecure
 * config: dev-default admin token, dev-default secrets key, or plaintext with no
 * explicit override. Loopback binds are exempt (local dev stays zero-config).
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  assertSafeToServe,
  isLoopbackHost,
  loadConfig,
  type Config,
} from "../src/config.js";

/** A real 32-byte key as 64 hex chars, so the secrets key is NOT the dev default. */
const REAL_KEY = "ab".repeat(32);

function cfg(env: Record<string, string | undefined>): Config {
  return loadConfig(env as NodeJS.ProcessEnv);
}

/** Swallow warnings by default; individual tests pass a capturing logger. */
const silent = { warn: (): void => {} };

test("isLoopbackHost: loopback vs routable classification", () => {
  for (const h of ["127.0.0.1", "localhost", "::1", "127.5.5.5", "::ffff:127.0.0.1"]) {
    assert.equal(isLoopbackHost(h), true, `${h} should be loopback`);
  }
  // 0.0.0.0 / :: bind ALL interfaces → routable (exposed), NOT loopback.
  for (const h of ["0.0.0.0", "::", "10.0.0.4", "relay.example.com", "192.168.1.9"]) {
    assert.equal(isLoopbackHost(h), false, `${h} should be routable`);
  }
  // FAIL-SAFE: a "127."-PREFIXED hostname (not a dotted quad) or an out-of-range
  // octet must NOT be mistaken for loopback — else the gate would be skipped for a
  // name that resolves off-box.
  for (const h of ["127.internal.corp", "127.0.0.1.evil.com", "127.999.0.1", "127.0.0"]) {
    assert.equal(isLoopbackHost(h), false, `${h} must be treated as routable`);
  }
});

test("loopback bind is exempt even with all dev defaults", () => {
  assert.doesNotThrow(() => assertSafeToServe(cfg({}), silent));
});

test("routable + dev admin token → hard-fail", () => {
  const c = cfg({ HOST: "0.0.0.0", RELAY_SECRETS_KEY: REAL_KEY, RELAY_ALLOW_INSECURE: "1" });
  assert.throws(() => assertSafeToServe(c, silent), /RELAY_ADMIN_TOKEN/);
});

test("routable + dev secrets key → hard-fail", () => {
  const c = cfg({ HOST: "0.0.0.0", RELAY_ADMIN_TOKEN: "strong-token", RELAY_ALLOW_INSECURE: "1" });
  assert.throws(() => assertSafeToServe(c, silent), /RELAY_SECRETS_KEY/);
});

test("routable + plaintext (no TLS / proxy / override) → hard-fail", () => {
  const c = cfg({
    HOST: "0.0.0.0",
    RELAY_ADMIN_TOKEN: "strong-token",
    RELAY_SECRETS_KEY: REAL_KEY,
  });
  assert.throws(() => assertSafeToServe(c, silent), /No TLS/);
});

test("routable + trustProxy + real secrets → OK (warns about permissive CORS)", () => {
  const warns: string[] = [];
  const c = cfg({
    HOST: "0.0.0.0",
    RELAY_ADMIN_TOKEN: "strong-token",
    RELAY_SECRETS_KEY: REAL_KEY,
    RELAY_TRUST_PROXY: "1",
  });
  assert.doesNotThrow(() => assertSafeToServe(c, { warn: (m) => warns.push(String(m)) }));
  assert.ok(warns.some((w) => /CORS/.test(w)), "should warn about reflect-any CORS");
});

test("routable + allowInsecure passes only with real tokens (and warns about plaintext)", () => {
  const warns: string[] = [];
  const c = cfg({
    HOST: "0.0.0.0",
    RELAY_ADMIN_TOKEN: "strong-token",
    RELAY_SECRETS_KEY: REAL_KEY,
    RELAY_ALLOW_INSECURE: "1",
    RELAY_CORS_ORIGINS: "https://app.example.com",
  });
  assert.doesNotThrow(() => assertSafeToServe(c, { warn: (m) => warns.push(String(m)) }));
  assert.ok(warns.some((w) => /PLAINTEXT/.test(w)), "should warn about plaintext override");
  // CORS allowlist is set, so NO cors warning this time.
  assert.ok(!warns.some((w) => /CORS/.test(w)));
});

test("routable + native TLS + real tokens + CORS allowlist → OK, no warnings", () => {
  const warns: string[] = [];
  const c = cfg({
    HOST: "0.0.0.0",
    RELAY_ADMIN_TOKEN: "strong-token",
    RELAY_SECRETS_KEY: REAL_KEY,
    RELAY_TLS_CERT_FILE: "/tmp/cert.pem",
    RELAY_TLS_KEY_FILE: "/tmp/key.pem",
    RELAY_CORS_ORIGINS: "https://app.example.com",
  });
  assert.doesNotThrow(() => assertSafeToServe(c, { warn: (m) => warns.push(String(m)) }));
  assert.equal(warns.length, 0);
});

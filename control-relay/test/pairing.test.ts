/**
 * pairing.test.ts — the {@link PairingStore} 2FA device-pairing code.
 * Deterministic via an explicit `now` argument on every method.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { PairingStore } from "../src/pairing.js";

const TTL = 5 * 60 * 1000; // 5 min

test("getOrCreate mints a 6-digit code and is stable until it expires", () => {
  const p = new PairingStore(TTL);
  const a = p.getOrCreate(1000);
  assert.match(a.code, /^\d{6}$/);
  assert.equal(a.expiresAt, 1000 + TTL);
  // A second call inside the window returns the SAME code (stable on-screen).
  const b = p.getOrCreate(2000);
  assert.equal(b.code, a.code);
  assert.equal(b.expiresAt, a.expiresAt);
});

test("getOrCreate mints a FRESH code once the old one expires", () => {
  const p = new PairingStore(TTL);
  const a = p.getOrCreate(0);
  const b = p.getOrCreate(TTL); // exactly at expiry → expired (expiresAt <= now)
  assert.notEqual(b.expiresAt, a.expiresAt);
  assert.equal(b.expiresAt, TTL + TTL);
});

test("rotate always mints a new code and expiry", () => {
  const p = new PairingStore(TTL);
  const a = p.getOrCreate(0);
  const b = p.rotate(10);
  assert.equal(b.expiresAt, 10 + TTL);
  // Extremely unlikely to collide, but assert the window moved regardless.
  assert.notEqual(a.expiresAt, b.expiresAt);
});

test("verifyAndConsume accepts the exact current code, then INVALIDATES it (single-use)", () => {
  const p = new PairingStore(TTL);
  const { code } = p.getOrCreate(0);
  assert.equal(p.verifyAndConsume(code, 1000), true);
  // Consumed: the same code no longer works…
  assert.equal(p.verifyAndConsume(code, 1001), false);
  // …and the next display poll shows a DIFFERENT code.
  const next = p.getOrCreate(1002);
  assert.notEqual(next.code, code);
});

test("verifyAndConsume rejects a wrong code without consuming the real one", () => {
  const p = new PairingStore(TTL);
  const { code } = p.getOrCreate(0);
  const wrong = code === "000000" ? "111111" : "000000";
  assert.equal(p.verifyAndConsume(wrong, 10), false);
  // The real code is still valid.
  assert.equal(p.verifyAndConsume(code, 20), true);
});

test("verifyAndConsume rejects an expired code", () => {
  const p = new PairingStore(TTL);
  const { code } = p.getOrCreate(0);
  assert.equal(p.verifyAndConsume(code, TTL + 1), false);
});

test("verifyAndConsume rejects a differently-sized candidate (length guard)", () => {
  const p = new PairingStore(TTL);
  p.getOrCreate(0);
  assert.equal(p.verifyAndConsume("12345", 1), false); // 5 digits
  assert.equal(p.verifyAndConsume("", 1), false);
});

test("brute-force guard: 5 wrong guesses FORCE-ROTATE the code (M2)", () => {
  const p = new PairingStore(TTL);
  const first = p.getOrCreate(0).code;
  const wrong = first === "000000" ? "111111" : "000000";
  // 5 misses against the same code → it rotates on the 5th.
  for (let i = 0; i < 5; i++) assert.equal(p.verifyAndConsume(wrong, 10 + i), false);
  const after = p.getOrCreate(100).code;
  assert.notEqual(after, first); // the target moved — the old code is dead
  // The now-current code still works (fail counter reset on rotate).
  assert.equal(p.verifyAndConsume(after, 200), true);
});

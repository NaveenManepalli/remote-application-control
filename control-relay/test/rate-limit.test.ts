/**
 * rate-limit.test.ts — the fixed-window {@link RateLimiter} + {@link clientIp}.
 * Deterministic via an injected clock; the background sweep is disabled
 * (`sweepEveryMs: 0`) so no timer dangles.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import type { IncomingMessage } from "node:http";

import { RateLimiter, clientIp } from "../src/rate-limit.js";

test("allows up to max per window, then blocks", () => {
  const t = 1000;
  const rl = new RateLimiter({ windowMs: 1000, max: 3, now: () => t, sweepEveryMs: 0 });
  assert.equal(rl.check("k").allowed, true);
  assert.equal(rl.check("k").allowed, true);
  assert.equal(rl.check("k").allowed, true);
  const blocked = rl.check("k");
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.remaining, 0);
  assert.ok(blocked.retryAfterMs > 0 && blocked.retryAfterMs <= 1000);
});

test("window reset re-allows", () => {
  let t = 0;
  const rl = new RateLimiter({ windowMs: 1000, max: 1, now: () => t, sweepEveryMs: 0 });
  assert.equal(rl.check("k").allowed, true);
  assert.equal(rl.check("k").allowed, false); // over budget in the same window
  t = 1000; // window rolled over
  assert.equal(rl.check("k").allowed, true);
});

test("keys (scope:ip) are independent budgets", () => {
  const t = 0;
  const rl = new RateLimiter({ windowMs: 1000, max: 1, now: () => t, sweepEveryMs: 0 });
  assert.equal(rl.check("a").allowed, true);
  assert.equal(rl.check("b").allowed, true); // different key, own budget
  assert.equal(rl.check("a").allowed, false); // a is now over
});

test("prune evicts expired buckets to bound memory", () => {
  let t = 0;
  const rl = new RateLimiter({ windowMs: 100, max: 5, now: () => t, sweepEveryMs: 0 });
  rl.check("a");
  rl.check("b");
  assert.equal(rl.size, 2);
  t = 200; // both windows elapsed
  rl.prune();
  assert.equal(rl.size, 0);
});

test("clientIp ignores X-Forwarded-For unless trustProxy is set", () => {
  const req = {
    headers: { "x-forwarded-for": "9.9.9.9" },
    socket: { remoteAddress: "127.0.0.1" },
  } as unknown as IncomingMessage;
  // Untrusted: the attacker-controlled header must NOT be honored (else a caller
  // could forge a fresh key per request and dodge the limit).
  assert.equal(clientIp(req, false), "127.0.0.1");
  // Trusted single proxy: one entry ⇒ that's the address the proxy appended.
  assert.equal(clientIp(req, true), "9.9.9.9");
});

test("clientIp takes the proxy-appended (rightmost) hop, NOT the forgeable leftmost", () => {
  // Attacker prepends a forged "1.1.1.1"; a single appending proxy adds the real
  // socket addr "2.2.2.2" on the right. With trustedProxyHops=1 we take the right.
  const forged = {
    headers: { "x-forwarded-for": "1.1.1.1, 2.2.2.2" },
    socket: { remoteAddress: "10.0.0.1" },
  } as unknown as IncomingMessage;
  assert.equal(clientIp(forged, true, 1), "2.2.2.2");
  // No matter how many forged hops the attacker pads on the left, the real
  // (proxy-appended) address stays rightmost — so the key can't be spoofed.
  const padded = {
    headers: { "x-forwarded-for": "a, b, c, d, 2.2.2.2" },
    socket: { remoteAddress: "10.0.0.1" },
  } as unknown as IncomingMessage;
  assert.equal(clientIp(padded, true, 1), "2.2.2.2");
});

test("clientIp with two trusted hops takes the 2nd-from-right", () => {
  // client → P1 (appends real "9.9.9.9") → P2 (appends P1 addr): "forged, 9.9.9.9, P1"
  const twoHops = {
    headers: { "x-forwarded-for": "1.1.1.1, 9.9.9.9, 172.16.0.5" },
    socket: { remoteAddress: "172.16.0.5" },
  } as unknown as IncomingMessage;
  assert.equal(clientIp(twoHops, true, 2), "9.9.9.9");
});

test("clientIp falls back to the socket / 'unknown' on misconfig", () => {
  // Fewer XFF entries than trusted hops ⇒ don't trust a forgeable entry.
  const short = {
    headers: { "x-forwarded-for": "1.1.1.1" },
    socket: { remoteAddress: "10.0.0.9" },
  } as unknown as IncomingMessage;
  assert.equal(clientIp(short, true, 2), "10.0.0.9");

  const bare = { headers: {}, socket: {} } as unknown as IncomingMessage;
  assert.equal(clientIp(bare, true), "unknown");
});

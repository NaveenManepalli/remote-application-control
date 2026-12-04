/**
 * pairing.test.ts — the QR pairing payload contract (src/relay/pairing.ts).
 *
 * Locks down the round-trip between what the desktop extension encodes into its
 * Connect-panel QR and what the app accepts when scanning — and that non-pairing
 * QRs (plain URLs, other apps' codes, malformed/partial payloads) are rejected.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { encodePairing, parsePairing } from "../src/relay/pairing";

test("round-trip: encodePairing → parsePairing recovers url + token", () => {
  const url = "https://example-tunnel.trycloudflare.com";
  const token = "example-admin-token-0000000000000000000000000000";
  const parsed = parsePairing(encodePairing(url, token));
  assert.deepEqual(parsed, { url, token });
});

test("accepts the exact shape the extension emits (rac:1 + url + token)", () => {
  const payload = JSON.stringify({
    rac: 1,
    url: "http://192.168.1.8:4700",
    token: "abc123def456",
  });
  assert.deepEqual(parsePairing(payload), {
    url: "http://192.168.1.8:4700",
    token: "abc123def456",
  });
});

test("rejects non-pairing QRs", () => {
  assert.equal(parsePairing("https://example.com"), null); // a plain URL
  assert.equal(parsePairing("not json at all"), null);
  assert.equal(parsePairing("{}"), null);
  assert.equal(parsePairing(JSON.stringify({ url: "x", token: "y" })), null); // no rac marker
  assert.equal(parsePairing(JSON.stringify({ rac: 2, url: "x", token: "y" })), null); // wrong version
  assert.equal(parsePairing(JSON.stringify({ rac: 1, url: "x" })), null); // missing token
  assert.equal(parsePairing(JSON.stringify({ rac: 1, token: "y" })), null); // missing url
});

test("rejects blank / whitespace url or token", () => {
  assert.equal(parsePairing(JSON.stringify({ rac: 1, url: "  ", token: "y" })), null);
  assert.equal(parsePairing(JSON.stringify({ rac: 1, url: "x", token: "  " })), null);
});

test("rejects a numeric or object token (type-confusion)", () => {
  assert.equal(parsePairing(JSON.stringify({ rac: 1, url: "x", token: 123 })), null);
  assert.equal(parsePairing(JSON.stringify({ rac: 1, url: "x", token: { a: 1 } })), null);
});

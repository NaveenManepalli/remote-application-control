/**
 * forward-ledger.test.ts — the bridge's per-run delivery ledger, which lets a
 * reconnect backfill re-forward exactly the dropped events (no gaps, no dupes).
 * The subtle case is a backfill INTERLEAVING with the live tail after reconnect.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { ForwardLedger } from "../src/relay-bridge.js";

test("contiguous delivery advances the mark; delivered() reflects it", () => {
  const l = new ForwardLedger();
  assert.equal(l.contiguous("r"), -1);
  assert.equal(l.delivered("r", 0), false);
  l.record("r", 0);
  l.record("r", 1);
  l.record("r", 2);
  assert.equal(l.contiguous("r"), 2);
  assert.equal(l.delivered("r", 1), true);
  assert.equal(l.delivered("r", 3), false);
});

test("a gap holds seqs in 'ahead' until it is filled, then absorbs them", () => {
  const l = new ForwardLedger();
  l.record("r", 0);
  l.record("r", 2); // gap at 1
  assert.equal(l.contiguous("r"), 0, "mark cannot advance past the gap");
  assert.equal(l.delivered("r", 2), true, "2 is delivered (ahead of the gap)");
  assert.equal(l.delivered("r", 1), false);
  l.record("r", 1); // fills the gap
  assert.equal(l.contiguous("r"), 2, "filling 1 absorbs the ahead-of-gap 2");
});

test("reconnect interleave: a live seq jumps ahead, backfill fills the gap exactly once", () => {
  const l = new ForwardLedger();
  // Delivered 0..5 before the outage.
  for (let s = 0; s <= 5; s++) l.record("r", s);
  assert.equal(l.contiguous("r"), 5);

  // Outage: seqs 6..10 were DROPPED (never recorded — send failed).
  // Reconnect: a live event (11) is delivered FIRST, before backfill runs.
  l.record("r", 11);
  assert.equal(l.contiguous("r"), 5, "live 11 sits ahead of the 6..10 gap");
  assert.equal(l.delivered("r", 11), true);

  // Backfill: GET since=contiguous(=5) → the runner returns 6,7,8,9,10,11.
  const backfilled: number[] = [];
  for (const seq of [6, 7, 8, 9, 10, 11]) {
    if (l.delivered("r", seq)) continue; // 11 is already delivered → NOT re-sent
    backfilled.push(seq);
    l.record("r", seq);
  }

  assert.deepEqual(backfilled, [6, 7, 8, 9, 10], "only the true gap is re-forwarded (11 not re-sent)");
  assert.equal(l.contiguous("r"), 11, "no gap remains after backfill");
  for (let s = 0; s <= 11; s++) assert.equal(l.delivered("r", s), true);
});

test("runs are independent; LRU cap evicts the oldest", () => {
  const l = new ForwardLedger(2); // tiny cap
  l.record("a", 0);
  l.record("b", 0);
  l.record("c", 0); // evicts "a" (oldest)
  assert.deepEqual(l.runIds().sort(), ["b", "c"]);
  // An evicted run reads as not-delivered (safe: it would just be re-forwarded).
  assert.equal(l.delivered("a", 0), false);
  assert.equal(l.delivered("b", 0), true);
});

test("re-recording an already-delivered seq is a no-op", () => {
  const l = new ForwardLedger();
  l.record("r", 0);
  l.record("r", 0); // duplicate
  l.record("r", 1);
  assert.equal(l.contiguous("r"), 1);
});

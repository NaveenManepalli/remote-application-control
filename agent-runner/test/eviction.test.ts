/**
 * eviction.test.ts — the in-memory run-cap eviction policy (selectEvictions).
 * Finished runs go first; unfinished runs are a last resort so a parked-prompt
 * run (never `done`) can't defeat the memory bound; a project's latest run is
 * never evicted.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { selectEvictions } from "../src/server.js";

const runs = (n: number, done: boolean) =>
  Array.from({ length: n }, (_, i) => ({ runId: `${done ? "d" : "u"}${i}`, done }));

test("no eviction when under the cap", () => {
  assert.deepEqual(selectEvictions(runs(3, true), new Set(), 5), []);
});

test("evicts oldest FINISHED runs first, down to the cap", () => {
  const list = runs(5, true); // d0..d4, oldest first
  const out = selectEvictions(list, new Set(), 3);
  assert.deepEqual(out, ["d0", "d1"], "oldest two finished runs evicted");
});

test("never evicts a project's LATEST run", () => {
  const list = runs(5, true);
  const out = selectEvictions(list, new Set(["d0", "d1"]), 3);
  // d0/d1 are protected → must evict the next-oldest evictable (d2, d3).
  assert.deepEqual(out, ["d2", "d3"]);
  assert.ok(!out.includes("d0") && !out.includes("d1"));
});

test("last resort: unfinished runs are evicted when no finished run is left", () => {
  // All unfinished (e.g. all parked on prompts under PERMISSION_TIMEOUT_MS=0).
  const list = runs(5, false); // u0..u4
  const out = selectEvictions(list, new Set(["u4"]), 3);
  // u4 protected (latest); evict oldest unfinished u0, u1 to reach cap 3.
  assert.deepEqual(out, ["u0", "u1"]);
});

test("finished runs are preferred over unfinished at the same age", () => {
  // interleaved: u0(old), d1, u2, d3, u4 ; cap 3 → need to drop 2
  const list = [
    { runId: "u0", done: false },
    { runId: "d1", done: true },
    { runId: "u2", done: false },
    { runId: "d3", done: true },
    { runId: "u4", done: false },
  ];
  const out = selectEvictions(list, new Set(), 3);
  assert.deepEqual(out.sort(), ["d1", "d3"], "both finished runs go before any unfinished");
});

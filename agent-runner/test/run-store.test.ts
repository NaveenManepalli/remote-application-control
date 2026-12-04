/**
 * run-store.test.ts — the durable per-run event log. Proves an event history
 * written by one RunEventStore is readable by a FRESH one over the same dir (i.e.
 * survives a runner restart), and that unknown/unsafe runs are handled safely.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { RunEventStore } from "../src/run-store.js";
import type { RunnerEvent } from "../src/protocol.js";

/** Build a minimal, envelope-valid RunnerEvent for a given seq. */
function evt(runId: string, seq: number): RunnerEvent {
  return {
    v: 1,
    seq,
    ts: "2026-07-07T00:00:00.000Z",
    projectId: "proj-1",
    runId,
    type: "status",
    state: "running",
  } as unknown as RunnerEvent;
}

test("append then read round-trips in seq order; survives a 'restart'", () => {
  const dir = mkdtempSync(join(tmpdir(), "rac-runstore-"));
  try {
    const store = new RunEventStore(dir);
    for (let s = 0; s < 4; s++) store.append("run-1", evt("run-1", s));

    // Same process reads back what it wrote.
    const read = store.read("run-1");
    assert.ok(read);
    assert.deepEqual(read?.map((e) => e.seq), [0, 1, 2, 3]);

    // RESTART: a brand-new store over the same dir must still serve the history.
    const afterRestart = new RunEventStore(dir);
    const replay = afterRestart.read("run-1");
    assert.equal(replay?.length, 4);
    assert.deepEqual(replay?.map((e) => e.seq), [0, 1, 2, 3]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("read of an unknown run is undefined (caller 404s)", () => {
  const dir = mkdtempSync(join(tmpdir(), "rac-runstore-"));
  try {
    const store = new RunEventStore(dir);
    assert.equal(store.read("never-ran"), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an unsafe runId is refused (no path traversal): append no-ops, read is undefined", () => {
  const dir = mkdtempSync(join(tmpdir(), "rac-runstore-"));
  try {
    const store = new RunEventStore(dir);
    store.append("../evil", evt("../evil", 0)); // must not write outside runs/
    assert.equal(store.read("../evil"), undefined);
    assert.equal(store.read("a/b"), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a torn/partial final line is skipped, valid lines survive", () => {
  const dir = mkdtempSync(join(tmpdir(), "rac-runstore-"));
  try {
    mkdirSync(join(dir, "runs"), { recursive: true });
    // Two valid JSONL lines + a truncated final line (as after a crash mid-write).
    const file = join(dir, "runs", "run-x.jsonl");
    writeFileSync(
      file,
      `${JSON.stringify(evt("run-x", 0))}\n${JSON.stringify(evt("run-x", 1))}\n{"seq":2,"ts`,
      "utf8",
    );
    const store = new RunEventStore(dir);
    const read = store.read("run-x");
    assert.deepEqual(read?.map((e) => e.seq), [0, 1], "the torn line is skipped");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

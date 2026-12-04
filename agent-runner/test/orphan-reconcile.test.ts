/**
 * orphan-reconcile.test.ts — on startup, a persisted run whose log ends WITHOUT
 * a terminal event (its SDK subprocess died on the previous shutdown) is closed
 * out with a synthetic `run.error`, so a replaying client folds to a terminal
 * state instead of a run pinned "running" forever. Already-terminal runs are
 * left untouched.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { RunnerServer } from "../src/server.js";
import { RunEventStore } from "../src/run-store.js";
import { DEFAULTS } from "../src/config.js";
import type { RunnerEvent } from "../src/protocol.js";

function evt(runId: string, seq: number, type: string, extra: object = {}): RunnerEvent {
  return {
    v: 1,
    seq,
    ts: "2026-07-07T00:00:00.000Z",
    projectId: "proj-1",
    runId,
    type,
    ...extra,
  } as unknown as RunnerEvent;
}

function writeRun(dir: string, runId: string, events: RunnerEvent[]): void {
  writeFileSync(
    join(dir, "runs", `${runId}.jsonl`),
    events.map((e) => JSON.stringify(e)).join("\n") + "\n",
    "utf8",
  );
}

test("startup appends a synthetic run.error to an orphaned run; leaves terminal runs alone", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rac-orphan-"));
  try {
    mkdirSync(join(dir, "runs"), { recursive: true });
    // Orphan: last event is run.started (no terminal) — the runner died mid-run.
    writeRun(dir, "orphan", [
      evt("orphan", 0, "status", { state: "running" }),
      evt("orphan", 1, "run.started", { model: "claude" }),
    ]);
    // Completed: contains run.result but its LAST event is a trailing status:idle
    // (the realistic shape). Must NOT be touched — regression guard for the bug
    // where only the tail event was checked.
    writeRun(dir, "done", [
      evt("done", 0, "status", { state: "running" }),
      evt("done", 1, "run.result", { isError: false, numTurns: 1, durationMs: 1 }),
      evt("done", 2, "status", { state: "idle" }),
    ]);

    // Construct the server (does NOT listen) → reconcileOrphanedRuns runs in the
    // ctor. No listen() ⇒ no handles to tear down, so we don't call close().
    new RunnerServer({ config: { ...DEFAULTS, dataDir: dir } });

    const store = new RunEventStore(dir);

    const orphan = store.read("orphan");
    assert.equal(orphan?.length, 3, "a synthetic terminal event was appended");
    assert.equal(orphan?.[2].type, "run.error", "the synthetic event is a run.error");
    assert.equal(orphan?.[2].seq, 2, "it continues the persisted seq (1 → 2)");

    const done = store.read("done");
    assert.equal(done?.length, 3, "an already-terminal run is left untouched (no extra event)");
    assert.equal(done?.[2].type, "status", "its trailing status:idle is preserved as the last event");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

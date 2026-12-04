/**
 * run-store.ts — DURABLE per-run event persistence for the Agent Runner.
 *
 * The runner keeps each run's events in memory for fast live replay, but that
 * alone is lost on a restart — a client (or the relay bridge) then gets a 404
 * from `GET /runs/:id/events`, breaking reconnect catch-up. This write-through
 * store appends every event to a per-run JSONL file under `<dataDir>/runs/`, so:
 *
 *   - after a runner restart, `GET /runs/:id/events?since=` still serves the
 *     history from disk (the runner Map is the fast path; disk is the fallback);
 *   - the relay bridge can backfill the outage window from the runner even if the
 *     run is no longer held in memory.
 *
 * The file is the source of truth for a run's full history; the in-memory buffer
 * in server.ts is a bounded cache. Writes are best-effort: a failed append logs
 * once per run and does not disrupt the live run (the in-memory copy still works).
 *
 * Disk is NOT auto-pruned here — the relay is the durable store of record; these
 * files are a restart/backfill aid. Bounding on-disk retention is a follow-up.
 */

import { appendFileSync, readFileSync, readdirSync, mkdirSync } from "node:fs";
import { join } from "node:path";

import type { RunnerEvent } from "./protocol.js";

/** Only these characters are allowed in a runId → filename (UUIDs qualify). */
const SAFE_RUN_ID = /^[A-Za-z0-9_-]+$/;

export class RunEventStore {
  private readonly runsDir: string;
  /** runIds whose append already failed once — so we warn at most once each. */
  private readonly warned = new Set<string>();

  constructor(dataDir: string) {
    this.runsDir = join(dataDir, "runs");
    // Best-effort: if the dir can't be created, append() will warn per run.
    try {
      mkdirSync(this.runsDir, { recursive: true });
    } catch {
      /* surfaced later on first append */
    }
  }

  /** Absolute path to a run's JSONL file, or `undefined` for an unsafe id. */
  private fileFor(runId: string): string | undefined {
    if (!SAFE_RUN_ID.test(runId)) return undefined;
    return join(this.runsDir, `${runId}.jsonl`);
  }

  /** All persisted runIds (from the `*.jsonl` files). Empty if the dir is absent. */
  listRunIds(): string[] {
    let names: string[];
    try {
      names = readdirSync(this.runsDir);
    } catch {
      return [];
    }
    return names
      .filter((n) => n.endsWith(".jsonl"))
      .map((n) => n.slice(0, -".jsonl".length))
      .filter((id) => SAFE_RUN_ID.test(id));
  }

  /** Append one event as a JSONL line (best-effort; warns at most once per run). */
  append(runId: string, event: RunnerEvent): void {
    const file = this.fileFor(runId);
    if (file === undefined) return;
    try {
      appendFileSync(file, `${JSON.stringify(event)}\n`, "utf8");
    } catch (err) {
      if (!this.warned.has(runId)) {
        this.warned.add(runId);
        console.warn(
          `[agent-runner] could not persist events for run ${runId}: ` +
            `${err instanceof Error ? err.message : String(err)} ` +
            `(live replay still works from memory)`,
        );
      }
    }
  }

  /**
   * Read a run's full event history from disk, in ascending `seq` order.
   * Returns `undefined` when the run has no file (unknown run) so the caller can
   * 404; returns `[]` for an empty/corrupt file. Malformed lines are skipped.
   */
  read(runId: string): RunnerEvent[] | undefined {
    const file = this.fileFor(runId);
    if (file === undefined) return undefined;
    let raw: string;
    try {
      raw = readFileSync(file, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      // A real read error (permissions, etc.) — treat as "unknown" but log.
      console.warn(
        `[agent-runner] could not read persisted events for run ${runId}: ` +
          `${err instanceof Error ? err.message : String(err)}`,
      );
      return undefined;
    }
    const events: RunnerEvent[] = [];
    for (const line of raw.split("\n")) {
      if (line.length === 0) continue;
      try {
        events.push(JSON.parse(line) as RunnerEvent);
      } catch {
        /* skip a torn/partial final line */
      }
    }
    // Defensive: keep them ordered by seq even if the file was ever reordered.
    events.sort((a, b) => a.seq - b.seq);
    return events;
  }
}

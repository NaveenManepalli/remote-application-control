/**
 * eventstore.ts — the Control Relay's REPLAYABLE EVENT STORE.
 *
 * Every {@link RunnerEvent} a runner emits is durably appended here, keyed by
 * `(runId, seq)`, then fanned out to subscribed clients by the hub. This module
 * owns the DURABLE half: append + the replay reads that let a (re)connecting
 * client catch up from any cursor.
 *
 * Ordering + idempotency contract (enforced by the {@link StorageAdapter}):
 *   • `seq` is per-run, 0-based, monotonically increasing.
 *   • Append is IDEMPOTENT on `(runId, seq)` — a duplicate (e.g. a runner
 *     re-sending after reconnect) is silently ignored, never duplicated.
 *   • Reads return events in ascending `seq` order.
 *
 * Replay uses the {@link EventsPage} cursor model: a client polls
 * `readRun(runId, since)`, consumes `events`, then passes the returned `nextSeq`
 * back as the next `since`. `since`/`nextSeq` are the SAME kind of value, so the
 * page round-trips cleanly.
 */

import {
  RunnerEventSchema,
  type EventsPage,
  type RunnerEvent,
} from "./protocol.js";
import type { StorageAdapter } from "./db.js";

/** Sentinel cursor meaning "from the very beginning" (includes `seq === 0`). */
const FROM_START = -1;

export class EventStore {
  constructor(private readonly storage: StorageAdapter) {}

  /* ---- write ----------------------------------------------------------- */

  /**
   * Append one event. The strict ENVELOPE (v/seq/ts/projectId/runId/type) is
   * validated here — a malformed envelope is a programmer error and throws — but
   * the payload is pass-through (forward-compatible: unknown `type`s and new
   * payload fields are stored verbatim). Idempotent on `(runId, seq)`.
   */
  async append(event: RunnerEvent): Promise<boolean> {
    const result = RunnerEventSchema.safeParse(event);
    if (!result.success) {
      throw new Error(
        `EventStore.append: invalid event envelope — ${result.error.message}`,
      );
    }
    // Returns whether the event was NEWLY stored (vs a duplicate re-send), so a
    // caller can fire a once-per-event side effect (push) exactly once.
    return this.storage.appendEvent(event);
  }

  /* ---- replay reads ---------------------------------------------------- */

  /**
   * Read a replay page for one run: the events with `seq > sinceSeq`, ascending.
   *
   * @param sinceSeq the client's cursor; `seq > sinceSeq` events are returned.
   *   Defaults to {@link FROM_START} (`-1`) which includes `seq === 0`. Callers
   *   presenting a page over the wire should pass a value `>= 0` (the returned
   *   `since`/`nextSeq` are always clamped to `>= 0` so pages stay schema-valid).
   *
   * `nextSeq` is the cursor to pass as `since` on the next poll: the last
   * returned event's `seq`, or — when nothing new arrived — the (clamped) input
   * cursor, so an idle poll re-polls from the same place.
   */
  async readRun(
    runId: string,
    sinceSeq: number = FROM_START,
  ): Promise<EventsPage> {
    const events = await this.storage.readEvents(runId, sinceSeq);
    // The wire `since`/`nextSeq` are non-negative (EventsPageSchema); the `-1`
    // "from start" sentinel is an internal read detail and is clamped away here.
    const since = Math.max(sinceSeq, 0);
    const nextSeq =
      events.length > 0 ? events[events.length - 1].seq : since;
    return { runId, since, nextSeq, events };
  }

  /* ---- per-project catch-up helpers ------------------------------------ */

  /**
   * All stored events for a project, ordered by `(runId, seq)`. Optional `limit`
   * caps the row count. Useful for a bulk project-level backfill; for the
   * common "resume the current run" case prefer {@link latestRunPage}.
   */
  async readByProject(projectId: string, limit?: number): Promise<RunnerEvent[]> {
    return this.storage.readEventsByProject(projectId, limit);
  }

  /**
   * The most recent run's full replay page for a project, for catch-up when a
   * client subscribes without a cursor. Resolves the target run from the
   * project's recorded `lastRunId`, falling back to the runId of the newest
   * stored event. Returns `undefined` when the project has no events yet.
   */
  async latestRunPage(projectId: string): Promise<EventsPage | undefined> {
    const runId = await this.latestRunId(projectId);
    return runId === undefined ? undefined : this.readRun(runId, FROM_START);
  }

  /**
   * The id of a project's most recent run, or `undefined` if it has none.
   * Prefers the registry's recorded `lastRunId`; if that is unset, derives it
   * from the newest stored event (events are returned in `(runId, seq)` order,
   * so the last row belongs to the latest run).
   */
  async latestRunId(projectId: string): Promise<string | undefined> {
    const recorded = (await this.storage.getProject(projectId))?.lastRunId;
    if (recorded !== undefined) return recorded;

    const all = await this.storage.readEventsByProject(projectId);
    if (all.length === 0) return undefined;
    return all[all.length - 1].runId;
  }
}

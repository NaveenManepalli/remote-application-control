/**
 * permissions.ts — the Control Relay's PERMISSION-STATE tracker.
 *
 * When a run needs a human decision the runner emits a `permission.request`
 * event; a client later answers with a decision. The ROUTING of that decision
 * (client → relay → runner) lives in the hub. THIS module only tracks the
 * lifecycle STATE of each request so status views and replay stay accurate:
 *
 *   pending  ── recordRequest(event) ─▶ stored, added to the open set
 *   pending  ── resolve(id, behavior) ─▶ resolved, removed from the open set
 *
 * Durable truth (each request's fields + status) lives in the
 * {@link StorageAdapter}. Layered on top is an in-memory index of which requests
 * are still OPEN per run, so {@link getOpen} is cheap. That index is
 * process-local: after a restart it is empty and repopulates as new requests
 * flow through (individual requests remain readable from the store by id).
 */

import {
  PermissionRequestEventSchema,
  type PermissionBehavior,
  type RunnerEvent,
} from "./protocol.js";
import type { StorageAdapter, PermissionRequestRecord } from "./db.js";

export class PermissionTracker {
  /**
   * In-memory index of OPEN (still-pending) request ids per run, backing the
   * hot {@link getOpen} read. Entries are pruned as requests resolve; a run key
   * disappears once its last open request clears.
   */
  private readonly openByRun = new Map<string, Set<string>>();

  constructor(private readonly storage: StorageAdapter) {}

  /**
   * Record a `permission.request` as it flows through the relay. The event is
   * matched against {@link PermissionRequestEventSchema}; anything that is not a
   * well-formed permission request is ignored (returns `undefined`). Persistence
   * is idempotent on `requestId`, so a duplicate is harmless.
   *
   * Returns the stored {@link PermissionRequestRecord} (or `undefined` when the
   * event was not a permission request).
   */
  async recordRequest(
    event: RunnerEvent,
  ): Promise<PermissionRequestRecord | undefined> {
    const parsed = PermissionRequestEventSchema.safeParse(event);
    if (!parsed.success) return undefined;
    const e = parsed.data;

    await this.storage.createPermissionRequest({
      requestId: e.requestId,
      runId: e.runId,
      projectId: e.projectId,
      toolName: e.toolName,
      input: e.input,
      // The event's own timestamp is the request's creation time.
      createdAt: e.ts,
    });
    this.addOpen(e.runId, e.requestId);

    return this.storage.getPermissionRequest(e.requestId);
  }

  /**
   * Mark a request resolved with the client's `behavior` (allow/deny). Only a
   * `pending → resolved` transition mutates the row; a repeat call is a no-op
   * that returns the already-resolved record. Returns the current record, or
   * `undefined` if `requestId` is unknown.
   */
  async resolve(
    requestId: string,
    behavior: PermissionBehavior,
    nowMs: number = Date.now(),
  ): Promise<PermissionRequestRecord | undefined> {
    const rec = await this.storage.resolvePermissionRequest(
      requestId,
      behavior,
      nowMs,
    );
    if (rec !== undefined) this.removeOpen(rec.runId, requestId);
    return rec;
  }

  /**
   * The still-pending requests for a run, ordered by creation time. Reads each
   * candidate back from the store so the returned records reflect current status
   * (and self-heals the in-memory index by pruning any that are no longer
   * pending). Returns `[]` for a run with no open requests.
   */
  async getOpen(runId: string): Promise<PermissionRequestRecord[]> {
    const ids = this.openByRun.get(runId);
    if (ids === undefined) return [];

    const out: PermissionRequestRecord[] = [];
    for (const id of ids) {
      const rec = await this.storage.getPermissionRequest(id);
      if (rec !== undefined && rec.status === "pending") {
        out.push(rec);
      } else {
        // Unknown or already-resolved — drop it from the open index.
        ids.delete(id);
      }
    }
    if (ids.size === 0) this.openByRun.delete(runId);

    out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return out;
  }

  /** Read a single request by id (durable), regardless of status. */
  async getRequest(
    requestId: string,
  ): Promise<PermissionRequestRecord | undefined> {
    return this.storage.getPermissionRequest(requestId);
  }

  /**
   * All still-pending requests for a run, read straight from DURABLE storage
   * (unlike {@link getOpen}, which is backed by a process-local index that is
   * empty after a restart). Used by orphan-run reconciliation to find prompts
   * that outlived their runner across a relay restart. Oldest first.
   */
  async listPendingByRun(runId: string): Promise<PermissionRequestRecord[]> {
    return this.storage.listPendingPermissionRequests(runId);
  }

  /* ---- in-memory open index -------------------------------------------- */

  private addOpen(runId: string, requestId: string): void {
    let ids = this.openByRun.get(runId);
    if (ids === undefined) {
      ids = new Set<string>();
      this.openByRun.set(runId, ids);
    }
    ids.add(requestId);
  }

  private removeOpen(runId: string, requestId: string): void {
    const ids = this.openByRun.get(runId);
    if (ids === undefined) return;
    ids.delete(requestId);
    if (ids.size === 0) this.openByRun.delete(runId);
  }
}

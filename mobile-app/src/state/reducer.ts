/**
 * reducer.ts — PURE, React-Native-free view state.
 *
 * A {@link ProjectView} is the folded-up state of one project's chat thread:
 * the full event log plus derived status, pending permissions, the last result,
 * and running stats. {@link ingestEvent} is a pure `(view, event) => view`
 * function — no mutation, no side effects, no RN/React imports — so it is unit
 * testable under `node:test`. It imports ONLY types from `../relay/protocol.js`.
 */

import type {
  PermissionRequestPayload,
  PermissionResolvedEvent,
  RunnerEvent,
  RunResultEvent,
  RunState,
  StatusEvent,
} from "../relay/protocol.js";

/** Running totals accumulated across a project's runs. */
export interface ProjectStats {
  runs: number;
  totalCostUsd: number;
  /** Tokens consumed across the project's runs (shown instead of cost). */
  totalTokens: number;
  events: number;
  /** ISO timestamp of the most recent event, if any. */
  lastActivity?: string;
}

/** The folded-up state of one project's thread. */
export interface ProjectView {
  status: RunState;
  currentRunId?: string;
  sessionId?: string;
  events: RunnerEvent[];
  pendingPermissions: PermissionRequestPayload[];
  lastResult?: RunResultEvent;
  stats: ProjectStats;
  /**
   * Highest seq folded per run — the idempotency guard. An event whose seq is
   * `<= lastSeqByRun[runId]` was already folded and is skipped, so replaying the
   * latest run on (re)subscribe, restoring a persisted view, and the live tail can
   * all overlap without duplicating events. (seq is per-run 0-based monotonic.)
   */
  lastSeqByRun: Record<string, number>;
}

/** A fresh, empty view for a project we have not seen any events for yet. */
export function emptyProjectView(): ProjectView {
  return {
    status: "idle",
    events: [],
    pendingPermissions: [],
    stats: { runs: 0, totalCostUsd: 0, totalTokens: 0, events: 0 },
    lastSeqByRun: {},
  };
}

/**
 * Fold one event into a view, returning a NEW view (never mutates the input).
 *
 *  - appends the event to the log;
 *  - tracks `currentRunId` / `sessionId` from the envelope;
 *  - updates `status` from `status`, `permission.*`, `run.started`, and
 *    terminal (`run.result` / `run.error`) events;
 *  - adds a pending permission on `permission.request`, removes it on
 *    `permission.resolved`;
 *  - records `lastResult` and accumulates run + cost stats on `run.result`.
 */
export function ingestEvent(view: ProjectView, event: RunnerEvent): ProjectView {
  // Idempotency: skip an event already folded for its run (replay/persistence/tail
  // can overlap). seq is per-run 0-based monotonic, so `<= lastSeen` means seen.
  // `?? {}` tolerates a persisted/legacy view that predates this field.
  const seenByRun = view.lastSeqByRun ?? {};
  const lastSeen = seenByRun[event.runId];
  if (lastSeen !== undefined && event.seq <= lastSeen) return view;

  let status: RunState = view.status;
  let pendingPermissions = view.pendingPermissions;
  let lastResult = view.lastResult;

  const stats: ProjectStats = {
    ...view.stats,
    events: view.stats.events + 1,
    lastActivity: event.ts,
  };

  switch (event.type) {
    case "run.started": {
      status = "running";
      break;
    }
    case "status": {
      status = (event as StatusEvent).state;
      break;
    }
    case "permission.request": {
      const req = event as PermissionRequestPayload;
      pendingPermissions = [
        ...pendingPermissions.filter((p) => p.requestId !== req.requestId),
        req,
      ];
      status = "needs-approval";
      break;
    }
    case "permission.resolved": {
      const res = event as PermissionResolvedEvent;
      pendingPermissions = pendingPermissions.filter(
        (p) => p.requestId !== res.requestId,
      );
      // A resolved prompt means the run resumes — unless more are still pending.
      if (status === "needs-approval") {
        status = pendingPermissions.length > 0 ? "needs-approval" : "running";
      }
      break;
    }
    case "run.result": {
      const result = event as RunResultEvent;
      lastResult = result;
      stats.runs = view.stats.runs + 1;
      stats.totalCostUsd =
        view.stats.totalCostUsd +
        (Number.isFinite(result.totalCostUsd) ? result.totalCostUsd : 0);
      // Accumulate tokens too (shown on the dashboard). `?? 0` tolerates a
      // persisted view / older runner event that predates the field.
      stats.totalTokens =
        (view.stats.totalTokens ?? 0) +
        (typeof result.totalTokens === "number" ? result.totalTokens : 0);
      status = "idle";
      // A terminal event ends the run: any prompt still showing is stale (the run
      // is over — tapping it can't be answered). Clear the cards so a missed
      // permission.resolved can't leave a dead approve/deny lingering.
      pendingPermissions = [];
      break;
    }
    case "run.error": {
      status = "idle";
      pendingPermissions = [];
      break;
    }
    default:
      // Unknown / non-status-bearing event: log-only, forward-compatible.
      break;
  }

  return {
    status,
    currentRunId: event.runId || view.currentRunId,
    sessionId: event.sessionId ?? view.sessionId,
    events: [...view.events, event],
    pendingPermissions,
    lastResult,
    stats,
    lastSeqByRun: { ...seenByRun, [event.runId]: event.seq },
  };
}

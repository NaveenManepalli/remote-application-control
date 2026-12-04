/**
 * registry.ts — the Control Relay's PROJECT REGISTRY.
 *
 * Two concerns, combined behind one small facade:
 *
 *   1. DURABLE binding (SQLite, via {@link StorageAdapter}) — every project the
 *      relay knows about, and WHICH runner announced/owns it. Survives restarts.
 *   2. LIVE presence (in-memory) — which runnerIds currently hold a gateway
 *      connection (are CONNECTED). This is process-local and intentionally NOT
 *      persisted: on restart every runner is "offline" until it re-dials.
 *
 * `listProjects()` / `getProject()` join the two: each returned
 * {@link ProjectSummary} is annotated with `online:boolean` computed from the
 * owning runner's live presence. The mobile "project list" uses this to grey out
 * projects whose runner is not currently reachable.
 *
 * The wire shape ({@link ProjectSummary}) deliberately omits `runnerId` — the
 * project→runner binding is a relay-internal detail. Callers that need the owner
 * use {@link ProjectRegistry.ownerRunnerId}.
 */

import { DEFAULT_TEAM_ID, type StorageAdapter, type ProjectRecord } from "./db.js";
import type { ProjectSummary, RunState } from "./protocol.js";

/**
 * A {@link ProjectSummary} annotated with live presence. `online` is `true` when
 * the runner that owns this project currently holds a gateway connection.
 */
export interface ProjectSummaryWithPresence extends ProjectSummary {
  online: boolean;
}

export class ProjectRegistry {
  /**
   * Set of runnerIds currently CONNECTED to THIS instance's gateway. Local
   * presence is derived purely from live socket lifecycle (see
   * {@link setRunnerOnline}); it is never persisted, so it is empty on boot and
   * repopulates as runners dial in. It backs the LOCAL send capability (the hub
   * only routes to runners whose socket this instance holds); the GLOBAL
   * `online` flag on project summaries is instead derived from the durable
   * `owner_instance` column (see {@link toSummary}), so a runner attached to a
   * sibling instance still reads as online here.
   */
  private readonly onlineRunners = new Set<string>();

  constructor(
    private readonly storage: StorageAdapter,
    /**
     * Stable id of THIS relay instance, stamped as a runner's `owner_instance`
     * when it connects here (see {@link setRunnerOwner}).
     */
    private readonly instanceId: string,
  ) {}

  /* ---- binding (durable) ----------------------------------------------- */

  /**
   * (Re)bind a runner's announced project set. Each {@link ProjectSummary} is
   * upserted and stamped with `runnerId` as its owner. Called right after a
   * runner enrolls/reconnects (its `projects` gateway frame) and whenever its
   * project list changes.
   *
   * Note: this is additive/idempotent — it upserts the announced rows but does
   * not delete rows the runner previously owned and no longer lists (the store
   * exposes no project-delete; stale rows simply read as `online:false` while
   * the runner is connected but no longer owns them). A future adapter may add
   * pruning without changing this contract.
   */
  async bindRunnerProjects(
    runnerId: string,
    projects: ProjectSummary[],
  ): Promise<void> {
    // Every project a runner announces inherits the runner's TEAM (threaded from
    // its team-scoped enrollment token). A legacy runner enrolled before team
    // scoping has no team → the DEFAULT team, so nothing is orphaned.
    const runner = await this.storage.getRunner(runnerId);
    const teamId = runner?.teamId ?? DEFAULT_TEAM_ID;
    for (const p of projects) {
      await this.storage.upsertProject({
        id: p.id,
        runnerId,
        name: p.name,
        path: p.path,
        status: p.status,
        createdAt: p.createdAt,
        lastRunId: p.lastRunId,
        teamId,
      });
    }
  }

  /* ---- reads (durable + presence join) --------------------------------- */

  /** All projects, each annotated with `online` from the owning runner. */
  async listProjects(): Promise<ProjectSummaryWithPresence[]> {
    const recs = await this.storage.listProjects();
    return Promise.all(recs.map((rec) => this.toSummary(rec)));
  }

  /**
   * Projects owned by `teamId`, each annotated with `online`. When `teamId` is
   * {@link DEFAULT_TEAM_ID} this ALSO includes legacy projects with a NULL team
   * (they resolve to the default team). Backs the team-scoped `GET /projects`.
   */
  async listProjectsByTeam(
    teamId: string,
  ): Promise<ProjectSummaryWithPresence[]> {
    const recs = await this.storage.listProjectsByTeam(teamId);
    return Promise.all(recs.map((rec) => this.toSummary(rec)));
  }

  /** One project (annotated), or `undefined` if the id is unknown. */
  async getProject(id: string): Promise<ProjectSummaryWithPresence | undefined> {
    const rec = await this.storage.getProject(id);
    return rec === undefined ? undefined : this.toSummary(rec);
  }

  /**
   * The team that owns `projectId` (a legacy NULL team resolves to
   * {@link DEFAULT_TEAM_ID}), or `undefined` when the project is unknown. Used to
   * enforce that a caller may only act on projects in its own team.
   */
  async projectTeamId(projectId: string): Promise<string | undefined> {
    const rec = await this.storage.getProject(projectId);
    return rec === undefined ? undefined : rec.teamId ?? DEFAULT_TEAM_ID;
  }

  /** The runnerId that owns `projectId`, or `undefined` if unknown. */
  async ownerRunnerId(projectId: string): Promise<string | undefined> {
    return (await this.storage.getProject(projectId))?.runnerId;
  }

  /**
   * Rename a project — set its user‑chosen DISPLAY name (blank/whitespace clears
   * it, reverting to the runner‑announced name). Overrides `name` on the wire and
   * survives the runner's project announce (which only writes the base `name`).
   */
  async renameProject(id: string, name: string): Promise<void> {
    const trimmed = name.trim();
    await this.storage.setProjectDisplayName(
      id,
      trimmed.length > 0 ? trimmed : undefined,
    );
  }

  /**
   * Raw {@link ProjectRecord}s a runner owns (with `status` + `lastRunId`) — the
   * internal shape orphan-run reconciliation needs (unlike {@link listProjects},
   * which returns the presence-annotated wire summary). Not exposed on the wire.
   */
  async ownedProjectRecords(runnerId: string): Promise<ProjectRecord[]> {
    return this.storage.listProjectsByRunner(runnerId);
  }

  /** Every raw {@link ProjectRecord} (internal; for the startup orphan sweep). */
  async allProjectRecords(): Promise<ProjectRecord[]> {
    return this.storage.listProjects();
  }

  /**
   * One raw {@link ProjectRecord} by id (with `runnerId` + `lastRunId`), or
   * `undefined` — the internal shape adopt-reconcile needs to compare the prior
   * owner against the announcing runner (unlike {@link getProject}'s wire summary).
   */
  async projectRecord(id: string): Promise<ProjectRecord | undefined> {
    return this.storage.getProject(id);
  }

  /**
   * The team a runner belongs to (its team-scoped enrollment token), or
   * {@link DEFAULT_TEAM_ID} for a legacy runner with no team / an unknown id.
   * Mirrors the team a project inherits in {@link bindRunnerProjects}, so a
   * runner selected for a team here will bind its new project to that same team.
   */
  async runnerTeamId(runnerId: string): Promise<string> {
    const runner = await this.storage.getRunner(runnerId);
    return runner?.teamId ?? DEFAULT_TEAM_ID;
  }

  /**
   * The relay INSTANCE that currently holds `projectId`'s runner gateway
   * connection (project → its runner → `owner_instance`), or `null` when no
   * instance owns it or the project is unknown. This is the seam a future
   * cross-instance router uses to decide whether a command routes locally or
   * must be forwarded to the owning instance.
   */
  async ownerInstance(projectId: string): Promise<string | null> {
    const project = await this.storage.getProject(projectId);
    if (project === undefined) return null;
    const runner = await this.storage.getRunner(project.runnerId);
    return runner?.ownerInstance ?? null;
  }

  /* ---- presence (in-memory, LOCAL) ------------------------------------- */

  /** Mark a runner CONNECTED (`true`) or disconnected (`false`) on THIS instance. */
  setRunnerOnline(runnerId: string, online: boolean): void {
    if (online) this.onlineRunners.add(runnerId);
    else this.onlineRunners.delete(runnerId);
  }

  /** Whether the given runner currently holds a gateway connection HERE. */
  isRunnerOnline(runnerId: string): boolean {
    return this.onlineRunners.has(runnerId);
  }

  /** Snapshot of every runnerId currently connected to THIS instance. */
  onlineRunnerIds(): string[] {
    return [...this.onlineRunners];
  }

  /* ---- ownership (durable, cross-instance) ----------------------------- */

  /**
   * Record (or clear) THIS instance's durable ownership of a runner's live
   * gateway connection. On connect we stamp `owner_instance = this.instanceId`;
   * on disconnect we clear it (`null`). The globally-visible `online` flag on
   * project summaries is derived from this column being non-null, so ownership
   * is visible across instances (unlike the in-memory local presence above).
   */
  async setRunnerOwner(runnerId: string, connected: boolean): Promise<void> {
    await this.storage.setRunnerOwner(
      runnerId,
      connected ? this.instanceId : null,
    );
  }

  /* ---- status (durable) ------------------------------------------------ */

  /**
   * Update a project's coarse status dot (idle · running · needs-approval) and,
   * optionally, the run that produced it. Delegates straight to the store.
   */
  async setProjectStatus(
    id: string,
    status: RunState,
    lastRunId?: string,
  ): Promise<void> {
    await this.storage.setProjectStatus(id, status, lastRunId);
  }

  /* ---- internal -------------------------------------------------------- */

  /**
   * Project a durable {@link ProjectRecord} onto the presence-annotated wire
   * shape. `online` reflects the owning runner's durable `owner_instance` being
   * non-null — i.e. SOME relay instance currently holds its gateway connection —
   * so it stays correct in a multi-instance deployment.
   */
  private async toSummary(
    rec: ProjectRecord,
  ): Promise<ProjectSummaryWithPresence> {
    const runner = await this.storage.getRunner(rec.runnerId);
    return {
      id: rec.id,
      // A user rename (displayName) overrides the runner-announced name on the wire.
      name: rec.displayName ?? rec.name,
      path: rec.path,
      createdAt: rec.createdAt,
      lastRunId: rec.lastRunId,
      status: rec.status,
      online: (runner?.ownerInstance ?? null) !== null,
      // Stamp the resolved team (legacy NULL → default) so clients can tell which
      // team a project belongs to.
      teamId: rec.teamId ?? DEFAULT_TEAM_ID,
    };
  }
}

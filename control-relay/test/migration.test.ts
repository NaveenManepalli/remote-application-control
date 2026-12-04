/**
 * migration.test.ts — proves an EXISTING pre-teams database upgrades cleanly.
 *
 * The teams/roles/secrets feature added `team_id` (and friends) to the
 * `client_tokens` / `projects` tables and new `teams` / `users` / `secrets`
 * tables + team indexes. `CREATE TABLE IF NOT EXISTS` is a NO-OP on tables that
 * already exist, so on an upgraded on-disk DB the new columns only appear via
 * the `ensureColumn()` ALTERs — and any index that references `team_id` MUST be
 * created AFTER those ALTERs. A regression where the team index sat inside the
 * `CREATE TABLE` block crashed boot with `SQLITE: no such column: team_id`.
 *
 * The in-memory tests never catch this (a fresh DB gets the columns from the
 * CREATE). This test writes a realistic PRE-TEAMS schema to a real file, seeds a
 * legacy runner/project/token, then opens `SqliteStorage` on that same file and
 * asserts the migration runs and the team-scoped surface works.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { SqliteStorage, DEFAULT_TEAM_ID } from "../src/db.js";

/** The relay's schema exactly as it existed BEFORE teams/roles/secrets. */
function writePreTeamsSchema(dbPath: string): void {
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  // No team_id anywhere; no teams/users/secrets tables; no team indexes.
  db.exec(`
    CREATE TABLE runners (
      id          TEXT PRIMARY KEY,
      name        TEXT NOT NULL,
      token_hash  TEXT NOT NULL,
      enrolled_at TEXT NOT NULL,
      last_seen   TEXT
    );
    CREATE TABLE enrollment_tokens (
      token_hash  TEXT PRIMARY KEY,
      name        TEXT,
      created_at  TEXT NOT NULL,
      expires_at  TEXT,
      consumed_at TEXT
    );
    CREATE TABLE client_tokens (
      token_hash TEXT PRIMARY KEY,
      label      TEXT,
      created_at TEXT NOT NULL,
      expires_at TEXT,
      revoked_at TEXT
    );
    CREATE TABLE projects (
      id          TEXT PRIMARY KEY,
      runner_id   TEXT NOT NULL,
      name        TEXT NOT NULL,
      path        TEXT NOT NULL,
      status      TEXT NOT NULL,
      created_at  TEXT NOT NULL,
      last_run_id TEXT,
      FOREIGN KEY (runner_id) REFERENCES runners (id) ON DELETE CASCADE
    );
    CREATE INDEX idx_projects_runner ON projects (runner_id);
  `);
  // Seed a legacy runner + project + client token (no team columns).
  db.prepare(
    `INSERT INTO runners (id, name, token_hash, enrolled_at) VALUES (?, ?, ?, ?)`,
  ).run("runner-legacy", "old-runner", "hash-abc", "2026-01-01T00:00:00.000Z");
  db.prepare(
    `INSERT INTO projects (id, runner_id, name, path, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(
    "proj-legacy",
    "runner-legacy",
    "legacy-project",
    "/tmp/legacy",
    "idle",
    "2026-01-02T00:00:00.000Z",
  );
  db.prepare(
    `INSERT INTO client_tokens (token_hash, label, created_at) VALUES (?, ?, ?)`,
  ).run("client-hash-xyz", "legacy-token", "2026-01-03T00:00:00.000Z");
  db.close();
}

test("upgrading a pre-teams on-disk DB migrates without error and enables team ops", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rac-migrate-"));
  const dbPath = join(dir, "relay.sqlite");
  try {
    writePreTeamsSchema(dbPath);

    // The regression: this constructor threw "no such column: team_id".
    const store = new SqliteStorage(dbPath);
    try {
      // Default team was auto-provisioned by the migration.
      const team = await store.getTeam(DEFAULT_TEAM_ID);
      assert.ok(team, "default team should exist after migration");

      // The legacy project survived and is now readable with a NULL team.
      const legacy = await store.getProject("proj-legacy");
      assert.ok(legacy, "legacy project should survive the migration");
      assert.equal(legacy?.name, "legacy-project");

      // A NULL-team legacy project is owned by the default team.
      const byTeam = await store.listProjectsByTeam(DEFAULT_TEAM_ID);
      assert.ok(
        byTeam.some((p) => p.id === "proj-legacy"),
        "default team should own the legacy NULL-team project",
      );

      // The new secrets surface works against the migrated project (proves the
      // secrets table + FK + team indexes all came into being coherently).
      await store.createSecret({
        id: "sec-1",
        projectId: "proj-legacy",
        name: "API_KEY",
        ciphertext: "opaque-blob",
      });
      const meta = await store.listSecretsMeta("proj-legacy");
      assert.equal(meta.length, 1);
      assert.equal(meta[0]?.name, "API_KEY");

      // Re-opening the SAME file a second time must also be a no-op (idempotent
      // migration — ensureColumn/index/default-team all guard against re-adding).
      const store2 = new SqliteStorage(dbPath);
      await store2.close();
    } finally {
      await store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

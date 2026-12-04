-- =============================================================================
-- %%PROJECT_NAME%% — Database Schema (%%DB_ENGINE%%)
-- =============================================================================
-- All DB creation / DDL scripts live here. Every change is logged in
-- DB-CHANGELOG.md (date / time / what / why). In the app these statements are
-- applied via versioned migrations (%%MIGRATION_TOOL%%) — keep this file in sync
-- with the migration set.
--
-- *** DATA HANDLING RULE ***
-- State here, in one line, what this database may and may NOT store (e.g. which
-- data classes are off-limits, what is kept by reference vs by value, retention).
-- Replace this placeholder with the project's real data-handling policy.
--
-- Conventions: %%DB_CONVENTIONS%%
-- =============================================================================

-- Enable required extensions (configured, comma-separated: %%DB_EXTENSIONS%%).
-- One CREATE EXTENSION per line; illustrative example below — adjust to match.
CREATE EXTENSION IF NOT EXISTS pgcrypto;   -- gen_random_uuid()

-- ----------------------------------------------------------------------------
-- Enums
-- ----------------------------------------------------------------------------
-- Native enum types: snake_case names, lowercase values. ONE illustrative type;
-- replace with the project's real enums.
CREATE TYPE example_status AS ENUM ('active', 'archived');

-- ----------------------------------------------------------------------------
-- Tables
-- ----------------------------------------------------------------------------
-- snake_case, plural table names, UUID PKs, UTC timestamps, soft-delete via
-- deleted_at. ONE illustrative table; replace with the project's real schema.
CREATE TABLE example_entities (
    id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name        TEXT NOT NULL,
    status      example_status NOT NULL DEFAULT 'active',
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at  TIMESTAMPTZ                              -- soft-delete
);
CREATE INDEX idx_example_entities_status ON example_entities(status);

-- =============================================================================
-- End of schema. Update DB-CHANGELOG.md for every change to this file.
-- =============================================================================

/**
 * auth.ts — the Control Relay's authentication service.
 *
 * The relay recognises THREE kinds of credential, all opaque bearer tokens:
 *
 *   • CLIENT tokens      — durable bearers a mobile/web client presents on every
 *                          REST call + client WebSocket. Minted by an admin.
 *   • ENROLLMENT tokens  — ONE-TIME secrets an admin hands to a fresh runner.
 *                          The runner presents it once (`enroll` frame); the
 *                          relay consumes it and issues a durable runner token.
 *   • RUNNER tokens      — durable bearers a runner presents on reconnect
 *                          (`hello` frame) to re-attach its gateway socket.
 *
 * Plus the ADMIN token (from {@link Config}) that guards the mint endpoints.
 *
 * Security invariants (delegated to the {@link StorageAdapter}):
 *   • Token PLAINTEXT is never stored — only its sha-256 hash. A minted token is
 *     returned to the caller exactly ONCE; thereafter only the hash exists.
 *   • Every plaintext is CSPRNG entropy ({@link generateToken}, crypto.randomBytes).
 *   • Secret-vs-secret comparisons are CONSTANT-TIME where a direct compare is
 *     unavoidable (the admin token — see {@link timingSafeStringEqual}). Token
 *     verification never does a direct string compare at all: it hashes the
 *     presented token and looks the hash up in the store (an index probe), so
 *     the plaintext never participates in a byte-by-byte comparison.
 */

import { createHash, timingSafeEqual, randomBytes } from "node:crypto";

import {
  generateToken,
  DEFAULT_TEAM_ID,
  type StorageAdapter,
  type TeamRecord,
} from "./db.js";
import { SecretsCrypto } from "./crypto-secrets.js";
import type { Config } from "./config.js";
import type { TokenResponse, EnrollmentTokenResponse } from "./protocol.js";
import type { GoogleIdentity } from "./google-auth.js";

/* -------------------------------------------------------------------------- */
/*  Errors                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * A typed authentication failure. `code` is a stable, machine-readable slug the
 * gateway can echo into a {@link GatewayErrorFrame} (e.g. `bad_token`).
 */
export class AuthError extends Error {
  constructor(
    message: string,
    /** Stable slug, e.g. `enrollment_invalid`. */
    readonly code: string,
  ) {
    super(message);
    this.name = "AuthError";
  }
}

/* -------------------------------------------------------------------------- */
/*  Public result shapes                                                       */
/* -------------------------------------------------------------------------- */

/** Optional inputs when consuming an enrollment token to mint a runner. */
export interface EnrollOptions {
  /** Preferred display name for the runner (falls back to the token's name). */
  name?: string;
  /**
   * Request a SPECIFIC runner id (e.g. a re-enroll after the durable runner
   * token was lost). When omitted a fresh id is generated. Re-using an existing
   * id ROTATES that runner's durable token (the old token stops verifying).
   */
  runnerId?: string;
}

/**
 * The outcome of a successful {@link AuthService.consumeEnrollmentToken}: a
 * freshly-issued durable runner token (plaintext, returned ONCE) + the runner id
 * it authenticates as. Only the token's hash is persisted on the runner row.
 */
export interface EnrollmentResult {
  runnerId: string;
  /** Durable runner-token plaintext — surfaced to the runner exactly once. */
  runnerToken: string;
  name: string;
  /**
   * Team the runner (and the projects it announces) belongs to — taken from the
   * team-scoped enrollment token, defaulting to {@link DEFAULT_TEAM_ID} for a
   * legacy (pre-team) enrollment token.
   */
  teamId: string;
}

/* -------------------------------------------------------------------------- */
/*  Roles                                                                      */
/* -------------------------------------------------------------------------- */

/**
 * A team member's authority level. Totally ordered: `owner` > `admin` > `member`.
 * An OWNER can manage the team (users, tokens, secrets); an ADMIN can operate
 * projects + secrets; a MEMBER can drive runs but not manage secrets/users. The
 * relay stores the role as free TEXT (`ClientTokenRecord.role` / `UserRecord.role`)
 * and narrows it here.
 */
export type Role = "owner" | "admin" | "member";

/** Numeric rank backing the role ordering (higher = more authority). */
const ROLE_RANK: Record<Role, number> = { owner: 3, admin: 2, member: 1 };

/** Every valid {@link Role}, most-privileged first. */
export const ROLES: readonly Role[] = ["owner", "admin", "member"];

/** `true` when `role` has AT LEAST `min`'s authority (owner ≥ admin ≥ member). */
export function roleAtLeast(role: Role, min: Role): boolean {
  return ROLE_RANK[role] >= ROLE_RANK[min];
}

/**
 * Narrow a stored role string to a {@link Role}. A LEGACY token/user with no
 * role (`undefined`) — or an unrecognised value — maps to `owner`, because the
 * pre-role world's admin-minted client tokens carried full authority.
 */
export function resolveRole(raw: string | undefined | null): Role {
  return raw === "owner" || raw === "admin" || raw === "member" ? raw : "owner";
}

/**
 * The identity a verified CLIENT token resolves to. A legacy (pre-team) token
 * maps to the {@link DEFAULT_TEAM_ID} team as an `owner`, so single-ADMIN_TOKEN
 * deployments keep working unchanged.
 */
export interface ClientIdentity {
  /** sha-256 of the presented token (its stored key). */
  tokenHash: string;
  /** Owning team id (legacy/no-team tokens resolve to {@link DEFAULT_TEAM_ID}). */
  teamId: string;
  /** Role this token acts as within its team. */
  role: Role;
  /** Owning user id, when the token was minted for a specific user. */
  userId?: string;
}

/** The result of {@link AuthService.bootstrapTeam}: the new team + its owner token. */
export interface BootstrapTeamResult {
  teamId: string;
  /** OWNER client-token plaintext — returned exactly once (only its hash is stored). */
  ownerToken: string;
  /** Id of the owner user created alongside the team. */
  userId: string;
}

/* -------------------------------------------------------------------------- */
/*  Constant-time string comparison                                            */
/* -------------------------------------------------------------------------- */

/**
 * Constant-time equality for two strings, tolerant of differing lengths.
 *
 * `crypto.timingSafeEqual` THROWS when its two buffers differ in length (and a
 * naive length check would itself leak length via an early return). We sidestep
 * both by comparing the fixed-width sha-256 DIGESTS of the inputs: the digests
 * are always 32 bytes (so `timingSafeEqual` never throws), and equal digests
 * imply equal inputs (sha-256 is collision-resistant), so no information about
 * the secret's length or content leaks through comparison timing.
 */
function timingSafeStringEqual(a: string, b: string): boolean {
  const da = createHash("sha256").update(a, "utf8").digest();
  const db = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(da, db);
}

/** Generate a fresh, unguessable runner id. */
function newRunnerId(): string {
  return `runner_${randomBytes(12).toString("hex")}`;
}

/** Generate a fresh, unguessable team id. */
function newTeamId(): string {
  return `team_${randomBytes(10).toString("hex")}`;
}

/** Generate a fresh, unguessable user id. */
function newUserId(): string {
  return `user_${randomBytes(10).toString("hex")}`;
}

/* -------------------------------------------------------------------------- */
/*  AuthService                                                                */
/* -------------------------------------------------------------------------- */

/**
 * Stateless (all durable state lives in {@link StorageAdapter}) auth service.
 * Every time-sensitive path takes an explicit `nowMs` (defaulting to
 * `Date.now()`) so expiry/consumption behaviour is deterministic in tests.
 */
export class AuthService {
  /** At-rest secret encryption, keyed by {@link Config.secretsKey}. */
  private readonly secrets: SecretsCrypto;

  constructor(
    private readonly storage: StorageAdapter,
    private readonly config: Config,
  ) {
    this.secrets = new SecretsCrypto(config.secretsKey);
  }

  /* ---- default team / bootstrap --------------------------------------- */

  /**
   * Idempotently ensure the {@link DEFAULT_TEAM_ID} team exists. The config
   * ADMIN_TOKEN is treated as an OWNER of this team, and every legacy token /
   * project with no team resolves here. Call once at startup (the storage layer
   * also ensures it on `init()`, so this is belt-and-suspenders).
   */
  async ensureDefaultTeam(): Promise<TeamRecord> {
    return this.storage.ensureDefaultTeam();
  }

  /**
   * Create a brand-new team with an initial OWNER user, and mint that owner a
   * durable client token. Returns the team id, the owner user id, and the owner
   * token plaintext (returned ONCE — only its hash is stored).
   */
  async bootstrapTeam(
    args: { name: string },
    nowMs: number = Date.now(),
  ): Promise<BootstrapTeamResult> {
    const teamId = newTeamId();
    await this.storage.createTeam({ id: teamId, name: args.name });

    const userId = newUserId();
    await this.storage.createUser({
      id: userId,
      teamId,
      name: `${args.name} owner`,
      role: "owner",
    });

    const token = await this.mintScopedToken(
      { teamId, role: "owner", userId, label: `${args.name} owner` },
      nowMs,
    );
    return { teamId, ownerToken: token.token, userId };
  }

  /** Look up a team by id (used to validate a `:teamId` path segment). */
  async getTeam(teamId: string): Promise<TeamRecord | undefined> {
    return this.storage.getTeam(teamId);
  }

  /**
   * Mint a durable CLIENT token scoped to an EXISTING team + role (no specific
   * user). Returns the plaintext once. Used to add teammate tokens after
   * {@link bootstrapTeam}.
   */
  async mintTeamToken(
    args: { teamId: string; role: Role; label?: string },
    nowMs: number = Date.now(),
  ): Promise<TokenResponse> {
    return this.mintScopedToken(
      { teamId: args.teamId, role: args.role, label: args.label },
      nowMs,
    );
  }

  /* ---- admin ----------------------------------------------------------- */

  /**
   * Guard for the admin (token-minting) endpoints. Compares `headerValue`
   * against {@link Config.adminToken} in constant time. A leading `Bearer `
   * (case-insensitive) is tolerated so the same value works in an
   * `Authorization` header or a bare token field. Returns `false` for a
   * missing/blank header.
   */
  requireAdmin(headerValue: string | undefined | null): boolean {
    if (headerValue === undefined || headerValue === null) return false;
    const presented = stripBearer(headerValue).trim();
    if (presented.length === 0) return false;
    return timingSafeStringEqual(presented, this.config.adminToken);
  }

  /* ---- client tokens --------------------------------------------------- */

  /**
   * Mint a durable CLIENT bearer token in the DEFAULT team as an OWNER. This is
   * the BACKWARD-COMPATIBLE path used by `POST /admin/client-tokens`: the config
   * ADMIN_TOKEN owns the default team, so tokens it mints are owners there.
   * Returns the plaintext ONCE (only its hash is stored). `expiresAt` is present
   * iff {@link Config.clientTokenTtlMs} is set; otherwise the token never expires.
   */
  async mintClientToken(
    label?: string,
    nowMs: number = Date.now(),
  ): Promise<TokenResponse> {
    return this.mintScopedToken(
      { teamId: DEFAULT_TEAM_ID, role: "owner", label },
      nowMs,
    );
  }

  /**
   * Shared implementation behind {@link mintClientToken}, {@link mintTeamToken},
   * and {@link bootstrapTeam}: mint + persist a client token scoped to a team +
   * role (+ optional user), returning the plaintext once.
   */
  private async mintScopedToken(
    args: { teamId: string; role: Role; userId?: string; label?: string },
    nowMs: number,
  ): Promise<TokenResponse> {
    const token = generateToken();
    const createdAt = new Date(nowMs).toISOString();
    const expiresAt =
      this.config.clientTokenTtlMs === undefined
        ? undefined
        : new Date(nowMs + this.config.clientTokenTtlMs).toISOString();

    await this.storage.createClientToken({
      tokenHash: this.storage.hashToken(token),
      label: args.label,
      createdAt,
      expiresAt,
      teamId: args.teamId,
      role: args.role,
      userId: args.userId,
    });

    return { token, kind: "client", expiresAt };
  }

  /**
   * Verify a presented client token. Returns the token's {@link ClientIdentity}
   * (tokenHash + team + role + userId) when it exists, is not revoked, and is not
   * expired at `nowMs`; otherwise `null`. A LEGACY token with no team/role maps
   * to the {@link DEFAULT_TEAM_ID} team as an `owner`, so old tokens keep full
   * access. The `null` return keeps the boolean sense
   * (`if (!auth.verifyClientToken(t))`).
   */
  async verifyClientToken(
    token: string,
    nowMs: number = Date.now(),
  ): Promise<ClientIdentity | null> {
    const rec = await this.storage.verifyClientToken(
      this.storage.hashToken(token),
      nowMs,
    );
    if (rec === undefined) return null;
    return {
      tokenHash: rec.tokenHash,
      teamId: rec.teamId ?? DEFAULT_TEAM_ID,
      role: resolveRole(rec.role),
      userId: rec.userId,
    };
  }

  /**
   * Revoke a client token. Returns `true` iff a still-live token was revoked
   * (an unknown/already-revoked token yields `false`).
   */
  async revokeClientToken(
    token: string,
    nowMs: number = Date.now(),
  ): Promise<boolean> {
    return this.storage.revokeClientToken(this.storage.hashToken(token), nowMs);
  }

  /* ---- google sign-in (P-B: identity → account) ------------------------ */

  /**
   * Map a VERIFIED Google identity to an account. Finds the user by their Google
   * `sub`; on FIRST sign-in creates a fresh personal team + an OWNER user bound to
   * that `sub`. Returns the resolved `{ teamId, userId }`. (Token verification is
   * done by `verifyGoogleIdToken` before calling this — this method is pure storage,
   * so it is unit-testable without any network.)
   */
  async resolveGoogleUser(
    identity: GoogleIdentity,
  ): Promise<{ teamId: string; userId: string }> {
    const existing = await this.storage.getUserByGoogleSub(identity.sub);
    if (existing !== undefined) {
      return { teamId: existing.teamId, userId: existing.id };
    }
    // First sign-in for this Google account → its own team (tenancy boundary).
    const teamId = newTeamId();
    await this.storage.createTeam({ id: teamId, name: identity.email });
    const userId = newUserId();
    try {
      await this.storage.createUser({
        id: userId,
        teamId,
        name: identity.name ?? identity.email,
        role: "owner",
        googleSub: identity.sub,
        email: identity.email,
      });
    } catch (err) {
      // CONCURRENT first sign-in (phone + desktop close together): another request
      // already created the user for this `sub`, and the UNIQUE index on google_sub
      // rejected ours. Converge on the winner + drop the team we just orphaned.
      const winner = await this.storage.getUserByGoogleSub(identity.sub);
      if (winner !== undefined) {
        try {
          await this.storage.deleteTeam(teamId);
        } catch {
          /* best-effort orphan cleanup */
        }
        return { teamId: winner.teamId, userId: winner.id };
      }
      throw err; // a different failure — surface it
    }
    return { teamId, userId };
  }

  /**
   * Sign in with a verified Google identity: resolve (or create) the account and
   * mint a durable CLIENT token scoped to it (owner of the account's team). Used by
   * the mobile app — replaces the admin-token paste.
   */
  async googleSignIn(
    identity: GoogleIdentity,
    nowMs: number = Date.now(),
  ): Promise<{ token: string; teamId: string; userId: string; expiresAt?: string }> {
    const { teamId, userId } = await this.resolveGoogleUser(identity);
    const minted = await this.mintScopedToken(
      { teamId, role: "owner", userId, label: identity.email },
      nowMs,
    );
    return { token: minted.token, teamId, userId, expiresAt: minted.expiresAt };
  }

  /**
   * Enroll a runner under a verified Google identity's account: resolve (or create)
   * the account and mint a ONE-TIME enrollment token scoped to its team. Used by the
   * desktop extension so a machine registers under the signed-in account.
   */
  async googleEnroll(
    identity: GoogleIdentity,
    name?: string,
    nowMs: number = Date.now(),
  ): Promise<{ enrollmentToken: string; teamId: string; expiresAt?: string }> {
    const { teamId } = await this.resolveGoogleUser(identity);
    const minted = await this.mintEnrollmentToken(teamId, name, nowMs);
    return { enrollmentToken: minted.enrollmentToken, teamId, expiresAt: minted.expiresAt };
  }

  /* ---- enrollment tokens (one-time) ------------------------------------ */

  /**
   * Mint a ONE-TIME runner enrollment token, SCOPED TO A TEAM. Returns the
   * plaintext ONCE. It expires after {@link Config.enrollmentTokenTtlMs} and is
   * invalidated the moment a runner consumes it. `teamId` is threaded onto the
   * runner (and the projects it announces) at consume time; the
   * BACKWARD-COMPATIBLE `POST /admin/enrollment-tokens` path passes
   * {@link DEFAULT_TEAM_ID}. `name` is an optional label carried onto the runner
   * row at enroll time.
   */
  async mintEnrollmentToken(
    teamId: string = DEFAULT_TEAM_ID,
    name?: string,
    nowMs: number = Date.now(),
  ): Promise<EnrollmentTokenResponse> {
    const enrollmentToken = generateToken();
    const createdAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(
      nowMs + this.config.enrollmentTokenTtlMs,
    ).toISOString();

    await this.storage.createEnrollmentToken({
      tokenHash: this.storage.hashToken(enrollmentToken),
      name,
      createdAt,
      expiresAt,
      teamId,
    });

    return { enrollmentToken, expiresAt };
  }

  /**
   * Consume a one-time enrollment token and, on success, ISSUE a durable runner
   * token. The consume is atomic in the store (guards a double-use race). On any
   * failure — unknown, already-consumed, or expired token — throws
   * {@link AuthError} (`code: "enrollment_invalid"`).
   *
   * The new runner token's plaintext is returned to the caller exactly once;
   * only its hash is written to the runner row. Pass `opts.runnerId` to re-enroll
   * an existing runner (rotating its token); omit it to create a new runner.
   */
  async consumeEnrollmentToken(
    enrollmentToken: string,
    opts: EnrollOptions = {},
    nowMs: number = Date.now(),
  ): Promise<EnrollmentResult> {
    const consumed = await this.storage.consumeEnrollmentToken(
      this.storage.hashToken(enrollmentToken),
      nowMs,
    );
    if (consumed === undefined) {
      throw new AuthError(
        "enrollment token is unknown, already used, or expired",
        "enrollment_invalid",
      );
    }

    const runnerId = opts.runnerId ?? newRunnerId();
    const runnerToken = generateToken();
    const name = opts.name ?? consumed.name ?? runnerId;
    const enrolledAt = new Date(nowMs).toISOString();
    // A legacy (pre-team) enrollment token has no team → the default team.
    const teamId = consumed.teamId ?? DEFAULT_TEAM_ID;

    await this.storage.upsertRunner({
      id: runnerId,
      name,
      tokenHash: this.storage.hashToken(runnerToken),
      enrolledAt,
      lastSeen: enrolledAt,
      teamId,
    });

    return { runnerId, runnerToken, name, teamId };
  }

  /* ---- runner tokens --------------------------------------------------- */

  /**
   * Verify a durable runner token (the `hello` reconnect path). Returns the
   * owning `runnerId` when the token hash matches a known runner, else `null`.
   * (Runner tokens do not expire; a runner is de-authorised by deleting its row
   * or re-enrolling under the same id to rotate the token.)
   */
  async verifyRunnerToken(token: string): Promise<string | null> {
    const runner = await this.storage.getRunnerByTokenHash(
      this.storage.hashToken(token),
    );
    return runner?.id ?? null;
  }

  /* ---- secrets (at-rest crypto) --------------------------------------- */

  /**
   * Encrypt a secret VALUE into a self-contained at-rest blob (store as
   * `SecretRecord.ciphertext`). Never logs the plaintext. See `crypto-secrets.ts`.
   */
  encryptSecret(plaintext: string): string {
    return this.secrets.encrypt(plaintext);
  }

  /**
   * Decrypt a stored secret blob back to its plaintext. SERVER-SIDE ONLY (used
   * to inject secrets into a run's environment). Throws on tamper / wrong key.
   */
  decryptSecret(blob: string): string {
    return this.secrets.decrypt(blob);
  }
}

/* -------------------------------------------------------------------------- */
/*  Helpers                                                                    */
/* -------------------------------------------------------------------------- */

/** Strip a leading, case-insensitive `Bearer ` scheme from a header value. */
function stripBearer(value: string): string {
  const m = /^bearer\s+/i.exec(value);
  return m === null ? value : value.slice(m[0].length);
}

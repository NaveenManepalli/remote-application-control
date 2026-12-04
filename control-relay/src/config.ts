/**
 * config.ts — runtime configuration for the Control Relay.
 *
 * All configuration comes from environment variables with sane defaults so the
 * relay boots with near-zero setup for local development. Two secrets matter:
 *
 *   • ADMIN_TOKEN      — the bearer that guards the admin endpoints (minting
 *                        client + enrollment tokens). Set `RELAY_ADMIN_TOKEN`
 *                        in any real deployment. If it is UNSET we fall back to
 *                        a DETERMINISTIC dev-only value and flag it so index.ts
 *                        can print a loud warning. Never rely on the dev value
 *                        outside local development.
 *   • token TTLs       — client tokens default to NEVER expiring; runner
 *                        enrollment tokens default to a short 15-minute window.
 *
 * Paths resolve to absolute (portable across machines) and are env-overridable.
 * Nothing here reads or injects an Anthropic API key — the relay holds no model
 * logic; it only brokers between clients and agent runners.
 */

import { createHash, randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { PROTOCOL_VERSION, type ProtocolVersion } from "./protocol.js";
import { SqliteStorage, type StorageAdapter } from "./db.js";
import { PostgresStorage } from "./db-postgres.js";
import { loadSecretsKey } from "./crypto-secrets.js";

/** Which durable storage engine backs the relay. */
export type StorageKind = "sqlite" | "postgres";

/** Which fan-out transport carries cross-instance broadcasts. */
export type BroadcastKind = "memory" | "redis";

/** TLS material for serving HTTPS/WSS natively (paths, read at server start). */
export interface TlsConfig {
  /** PEM certificate (chain) file path. */
  certFile: string;
  /** PEM private key file path. */
  keyFile: string;
}

/** Fixed-window rate-limit policy for auth-sensitive endpoints. */
export interface RateLimitConfig {
  /** When `false`, the limiter is a no-op (dev override). */
  enabled: boolean;
  /** Window length in ms. */
  windowMs: number;
  /** Max requests per IP per window on a limited endpoint class. */
  maxPerWindow: number;
}

/** Push-notification dispatch policy. */
export interface PushConfig {
  /** `false` (default) = no push dispatch; device registration still works. */
  enabled: boolean;
  /** The provider. Only `"expo"` today (the Expo Push API fronts FCM + APNs). */
  provider: "expo";
  /** Expo Push endpoint. Overridable so tests can point it at a mock server. */
  expoPushUrl: string;
  /** Optional Expo push security access token (sent as a Bearer header). */
  expoAccessToken?: string;
}

/** Fully-resolved, typed runtime configuration. */
export interface Config {
  /** TCP port for the REST + WebSocket server. */
  port: number;
  /** Bind address. Defaults to loopback; set a routable host to expose it. */
  host: string;
  /**
   * `true` when {@link host} is NOT a loopback address (i.e. the relay is bound
   * to a routable/all-interfaces address and thus reachable off-box). Drives the
   * exposure gate in {@link assertSafeToServe}: on a routable host the dev-only
   * fallbacks (deterministic admin token, derived secrets key) and plaintext
   * transport are refused. Loopback binds stay zero-config for local dev.
   */
  hostIsRoutable: boolean;
  /**
   * Native TLS material (cert + key file paths). When set, the server serves
   * HTTPS + WSS; when unset it serves plaintext HTTP/WS (fine for loopback, or
   * behind a TLS-terminating proxy — see {@link trustProxy}).
   */
  tls?: TlsConfig;
  /**
   * `true` when the operator asserts TLS is terminated by an upstream proxy
   * (`RELAY_TRUST_PROXY=1`). Satisfies the exposure gate's transport requirement
   * without native TLS, and makes {@link RateLimitConfig} trust `X-Forwarded-For`
   * for the client IP.
   */
  trustProxy: boolean;
  /**
   * Number of TRUSTED reverse-proxy hops in front of the relay (`RELAY_TRUSTED_
   * PROXY_HOPS`, default 1). Only consulted when {@link trustProxy} is set. The
   * real client IP is read as the Nth-from-the-RIGHT `X-Forwarded-For` entry (the
   * hop the outermost trusted proxy appended) — NOT the leftmost, which is
   * client-supplied and forgeable. Set this to the exact number of proxies that
   * append to XFF (e.g. 2 for CDN→ingress) so rate-limit keys can't be spoofed.
   */
  trustedProxyHops: number;
  /**
   * `true` when the operator explicitly accepts serving PLAINTEXT on a routable
   * host (`RELAY_ALLOW_INSECURE=1`) — e.g. on a trusted private network. Downgrades
   * the TLS hard-fail to a loud warning. Does NOT waive the admin-token / secrets-key
   * requirements (those are never safe to omit off-loopback).
   */
  allowInsecure: boolean;
  /**
   * CORS Origin allowlist. `undefined` = reflect any Origin (localhost-friendly
   * dev default). When set, only these Origins receive an
   * `Access-Control-Allow-Origin` header (non-browser clients are unaffected).
   */
  corsOrigins?: string[];
  /** Rate-limit policy for `/admin/*`, `/ws`, and `/runner` auth surfaces. */
  rateLimit: RateLimitConfig;
  /** Push-notification dispatch policy (device registration works regardless). */
  push: PushConfig;
  /** Absolute path to the SQLite database file (parent dir is auto-created). */
  dbPath: string;
  /** Which durable storage engine to open (`createStorage` dispatches on this). */
  storage: StorageKind;
  /**
   * Postgres connection string, e.g. `postgres://user:pass@host:port/db`.
   * REQUIRED when {@link storage} is `"postgres"`; ignored for `"sqlite"`.
   */
  databaseUrl?: string;
  /**
   * Stable identifier for THIS relay instance. Recorded as a runner's
   * `ownerInstance` so a multi-instance deployment knows which node holds a
   * runner's live gateway connection. Defaults to a short random id minted at
   * load (stable for the lifetime of the process).
   */
  instanceId: string;
  /** Which fan-out transport carries cross-instance broadcasts. */
  broadcast: BroadcastKind;
  /** Redis connection string, e.g. `redis://host:port`. Used when {@link broadcast} is `"redis"`. */
  redisUrl?: string;
  /**
   * Allowed audiences for Google Sign-In ID tokens (`RELAY_GOOGLE_CLIENT_IDS`,
   * comma-separated) — the WEB + DESKTOP OAuth client IDs. When EMPTY, the
   * `POST /auth/google*` endpoints are DISABLED (return 501). A presented ID
   * token's `aud` must be one of these for sign-in to succeed.
   */
  googleClientIds: string[];
  /**
   * `true` when "Sign in with Google" additionally requires a DEVICE PAIRING CODE
   * (a 2nd factor shown on the machine, entered on the phone) — see `pairing.ts`.
   * Defaults to ON whenever Google sign-in is configured; set
   * `RELAY_REQUIRE_PAIRING_CODE=0` to disable (e.g. for headless tests). Always
   * `false` when Google is not configured (there is nothing to second-factor).
   */
  requirePairingCode: boolean;
  /** Lifetime (ms) of a device pairing code before it rotates. Env `RELAY_PAIRING_TTL_MS`, default 5 min. */
  pairingTtlMs: number;
  /** Bearer token guarding the admin (token-minting) endpoints. */
  adminToken: string;
  /**
   * `true` when {@link adminToken} was DERIVED (no `RELAY_ADMIN_TOKEN` set) —
   * a dev-only fallback. index.ts prints a warning and the token when this is
   * set so the operator knows to override it in production.
   */
  adminTokenIsDevDefault: boolean;
  /**
   * 32-byte AES-256 master key for AT-REST secret encryption (see
   * `crypto-secrets.ts`). Resolved from `RELAY_SECRETS_KEY` (64-hex or base64 of
   * 32 bytes); a deterministic dev-only key is derived when unset.
   */
  secretsKey: Buffer;
  /**
   * `true` when {@link secretsKey} was DERIVED (no `RELAY_SECRETS_KEY` set) — a
   * dev-only fallback. `loadSecretsKey` prints a loud warning at load time so the
   * operator knows to supply a real key (stored secrets are not secure under the
   * dev key). Surfaced here so higher layers can gate/label dev deployments.
   */
  secretsKeyIsDevDefault: boolean;
  /**
   * Time-to-live for minted CLIENT bearer tokens, in ms. `undefined` = the
   * tokens never expire (revoke explicitly instead).
   */
  clientTokenTtlMs?: number;
  /** Time-to-live for one-time runner ENROLLMENT tokens, in ms. */
  enrollmentTokenTtlMs: number;
  /**
   * Grace (ms) between a runner disconnecting and the relay terminating its
   * still-active runs (resolving dangling permission prompts + ending the run) so
   * a client is never stuck on a dead prompt. Longer than a normal reconnect;
   * `0` = terminate immediately. Default 45_000. Env: `RELAY_ORPHAN_GRACE_MS`.
   */
  orphanGraceMs: number;
  /** Wire-protocol version this relay speaks (stamped on health + events). */
  protocolVersion: ProtocolVersion;
}

// Package root = one level up from this file's directory (src/ -> package).
const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** 15 minutes, the default runner-enrollment window. */
const DEFAULT_ENROLLMENT_TTL_MS = 15 * 60 * 1000;

/** Baked-in defaults (used when the matching env var is unset/blank). */
export const DEFAULTS = {
  port: 4700,
  host: "127.0.0.1",
  dbPath: resolve(packageRoot, ".relay-data", "relay.sqlite"),
  enrollmentTokenTtlMs: DEFAULT_ENROLLMENT_TTL_MS,
  orphanGraceMs: 45_000,
  storage: "sqlite" as StorageKind,
  broadcast: "memory" as BroadcastKind,
} as const;

/* -------------------------------------------------------------------------- */
/*  Env parsing helpers                                                       */
/* -------------------------------------------------------------------------- */

/** Read a non-empty, trimmed string env var, else `undefined`. */
function str(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const raw = env[key];
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** First non-empty value across a preference-ordered list of env keys. */
function firstStr(
  env: NodeJS.ProcessEnv,
  ...keys: string[]
): string | undefined {
  for (const key of keys) {
    const v = str(env, key);
    if (v !== undefined) return v;
  }
  return undefined;
}

/**
 * Parse a string env var (across `keys`, in order) constrained to `allowed`,
 * case-insensitively; falls back to `fallback` when unset/blank/unrecognised.
 */
function enumStr<T extends string>(
  env: NodeJS.ProcessEnv,
  keys: string[],
  allowed: readonly T[],
  fallback: T,
): T {
  const raw = firstStr(env, ...keys)?.toLowerCase();
  return allowed.includes(raw as T) ? (raw as T) : fallback;
}

/** Parse a TCP port env var, falling back to `fallback` on missing/invalid. */
function port(env: NodeJS.ProcessEnv, key: string, fallback: number): number {
  const raw = str(env, key);
  if (raw === undefined) return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : fallback;
}

/** Resolve a path env var to absolute, falling back to `fallback`. */
function path(env: NodeJS.ProcessEnv, key: string, fallback: string): string {
  const raw = str(env, key);
  return raw === undefined ? fallback : resolve(raw);
}

/**
 * Parse a non-negative integer (milliseconds) env var.
 * Returns `fallback` when unset/blank/invalid. A `fallback` of `undefined`
 * means "no default" (the setting is optional).
 */
function ms(
  env: NodeJS.ProcessEnv,
  key: string,
  fallback: number | undefined,
): number | undefined {
  const raw = str(env, key);
  if (raw === undefined) return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

/**
 * Derive a DETERMINISTIC dev-only admin token. Deterministic so a developer
 * gets the same value every boot (no need to re-copy it), but obviously not a
 * secret — the seed is public in this source. Never use outside local dev.
 */
function devAdminToken(): string {
  const seed = "rac-control-relay::dev-admin::not-a-secret::override-in-prod";
  const digest = createHash("sha256").update(seed, "utf8").digest("hex");
  return `dev_admin_${digest.slice(0, 40)}`;
}

/**
 * Mint a short, per-process instance id (e.g. `relay-3f9a1c4d`) used when
 * `RELAY_INSTANCE_ID` is unset. Stable for the process lifetime (generated once
 * at config load) but not durable across restarts — set `RELAY_INSTANCE_ID`
 * explicitly for stable multi-instance ownership across reboots.
 */
function generateInstanceId(): string {
  return `relay-${randomBytes(4).toString("hex")}`;
}

/** Parse a boolean-ish env var (`1`/`true`/`yes`/`on`, case-insensitive). */
function bool(env: NodeJS.ProcessEnv, key: string): boolean {
  const raw = str(env, key)?.toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

/** True when a value is an explicit "off" (`0`/`false`/`no`/`off`). Used for default-ON flags. */
function isFalsey(raw: string | undefined): boolean {
  const v = raw?.toLowerCase();
  return v === "0" || v === "false" || v === "no" || v === "off";
}

/** Device pairing code lifetime before it rotates (5 minutes). */
const DEFAULT_PAIRING_TTL_MS = 5 * 60 * 1000;

/** Strict IPv4 loopback (127.0.0.0/8) as a dotted quad — NOT a prefix match. */
const IPV4_LOOPBACK = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/**
 * `true` when `host` is a loopback address (127.0.0.0/8, ::1, or `localhost`) —
 * i.e. NOT reachable off-box. `0.0.0.0` / `::` bind ALL interfaces and are
 * therefore treated as routable (exposed), NOT loopback.
 *
 * FAIL-SAFE: anything not provably loopback is treated as routable so the gate
 * still applies. In particular a hostname is matched against the strict IPv4
 * pattern (each octet 0–255) — NOT a `startsWith("127.")` prefix — so a name
 * like `127.internal.corp` that could resolve to a routable interface is NOT
 * mistaken for loopback and does not slip past {@link assertSafeToServe}.
 */
export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase();
  if (h === "localhost" || h === "::1" || h === "::ffff:127.0.0.1") return true;
  const m = IPV4_LOOPBACK.exec(h);
  if (m === null) return false;
  return m.slice(1).every((octet) => Number(octet) <= 255);
}

/** Parse the CORS Origin allowlist (`RELAY_CORS_ORIGINS`, comma-separated). */
function parseCorsOrigins(env: NodeJS.ProcessEnv): string[] | undefined {
  const raw = str(env, "RELAY_CORS_ORIGINS");
  if (raw === undefined) return undefined;
  const list = raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return list.length > 0 ? list : undefined;
}

/** Parse TLS cert/key file paths; throws if exactly one of the pair is set. */
function parseTls(env: NodeJS.ProcessEnv): TlsConfig | undefined {
  const certFile = str(env, "RELAY_TLS_CERT_FILE");
  const keyFile = str(env, "RELAY_TLS_KEY_FILE");
  if (certFile === undefined && keyFile === undefined) return undefined;
  if (certFile === undefined || keyFile === undefined) {
    throw new Error(
      "TLS is half-configured: set BOTH RELAY_TLS_CERT_FILE and " +
        "RELAY_TLS_KEY_FILE (or neither).",
    );
  }
  return { certFile: resolve(certFile), keyFile: resolve(keyFile) };
}

/** 60 requests / 60 s per IP on auth-sensitive endpoints — generous for humans. */
const DEFAULT_RATE_WINDOW_MS = 60_000;
const DEFAULT_RATE_MAX = 60;

/** Parse the rate-limit policy from the environment. */
function parseRateLimit(env: NodeJS.ProcessEnv): RateLimitConfig {
  return {
    enabled: !bool(env, "RELAY_RATE_LIMIT_DISABLED"),
    windowMs:
      ms(env, "RELAY_RATE_LIMIT_WINDOW_MS", DEFAULT_RATE_WINDOW_MS) ??
      DEFAULT_RATE_WINDOW_MS,
    maxPerWindow:
      ms(env, "RELAY_RATE_LIMIT_MAX", DEFAULT_RATE_MAX) ?? DEFAULT_RATE_MAX,
  };
}

/** The Expo Push API endpoint (fronts FCM + APNs). */
const DEFAULT_EXPO_PUSH_URL = "https://exp.host/--/api/v2/push/send";

/** Parse the push policy. `RELAY_PUSH=expo` enables dispatch; default is off. */
function parsePush(env: NodeJS.ProcessEnv): PushConfig {
  const enabled = firstStr(env, "RELAY_PUSH")?.toLowerCase() === "expo";
  return {
    enabled,
    provider: "expo",
    expoPushUrl: str(env, "EXPO_PUSH_URL") ?? DEFAULT_EXPO_PUSH_URL,
    ...(str(env, "EXPO_PUSH_ACCESS_TOKEN") !== undefined
      ? { expoAccessToken: str(env, "EXPO_PUSH_ACCESS_TOKEN") }
      : {}),
  };
}

/**
 * The EXPOSURE GATE. Throws if the relay would bind a ROUTABLE (non-loopback)
 * host with an insecure configuration; a no-op on a loopback bind (local dev
 * stays zero-config). Call this before {@link RelayServer.start} actually binds.
 *
 * On a routable host it HARD-FAILS when any of these hold:
 *   - the admin token is the deterministic dev default (`RELAY_ADMIN_TOKEN` unset),
 *   - the secrets key is the derived dev default (`RELAY_SECRETS_KEY` unset),
 *   - transport is plaintext (no native TLS, no `RELAY_TRUST_PROXY`) AND the
 *     operator has not explicitly set `RELAY_ALLOW_INSECURE=1`.
 *
 * It additionally WARNS (non-fatal) when serving plaintext-by-override, or when
 * CORS still reflects any Origin, on a routable host.
 */
export function assertSafeToServe(
  config: Config,
  logger: Pick<Console, "warn"> = console,
): void {
  if (!config.hostIsRoutable) return; // loopback dev — nothing to gate

  const problems: string[] = [];
  if (config.adminTokenIsDevDefault) {
    problems.push(
      "RELAY_ADMIN_TOKEN is unset — a deterministic, source-derivable dev admin " +
        "token would guard token minting. Set it to a strong secret.",
    );
  }
  if (config.secretsKeyIsDevDefault) {
    problems.push(
      "RELAY_SECRETS_KEY is unset — the secrets vault would encrypt under a " +
        "derived, source-guessable key (stored secrets would not be confidential). " +
        "Set a 32-byte key (64-hex or base64).",
    );
  }
  const transportSecure = config.tls !== undefined || config.trustProxy;
  if (!transportSecure && !config.allowInsecure) {
    problems.push(
      "No TLS — bearer tokens and the full event/audit stream would travel in " +
        "cleartext. Set RELAY_TLS_CERT_FILE + RELAY_TLS_KEY_FILE, or " +
        "RELAY_TRUST_PROXY=1 if TLS terminates at an upstream proxy, or " +
        "RELAY_ALLOW_INSECURE=1 to override on a trusted private network.",
    );
  }

  if (problems.length > 0) {
    throw new Error(
      `Refusing to bind the relay to a routable host (${config.host}) with an ` +
        `insecure configuration:\n` +
        problems.map((p) => `  - ${p}`).join("\n") +
        `\nThese fallbacks are permitted ONLY on a loopback (127.0.0.1) bind.`,
    );
  }

  // Non-fatal warnings on a routable host.
  if (!transportSecure && config.allowInsecure) {
    logger.warn(
      "[control-relay] WARNING: serving PLAINTEXT on a routable host " +
        "(RELAY_ALLOW_INSECURE=1). Bearer tokens and events are unencrypted in " +
        "transit — use only on a trusted private network.",
    );
  }
  if (config.corsOrigins === undefined) {
    logger.warn(
      "[control-relay] WARNING: CORS reflects any Origin on a routable host. Set " +
        "RELAY_CORS_ORIGINS to an allowlist to restrict browser clients.",
    );
  }
}

/* -------------------------------------------------------------------------- */
/*  loadConfig                                                                */
/* -------------------------------------------------------------------------- */

/**
 * Load configuration from an environment (defaults to `process.env`).
 *
 * Recognised variables:
 *   PORT                     (default 4700)
 *   HOST                     (default 127.0.0.1)
 *   DB_PATH                  (default <package>/.relay-data/relay.sqlite)
 *   RELAY_STORAGE | STORAGE  (sqlite | postgres; default sqlite)
 *   DATABASE_URL             (required when storage=postgres)
 *   RELAY_INSTANCE_ID        (default: a short random id minted at load)
 *   RELAY_BROADCAST | BROADCAST (memory | redis; default memory)
 *   REDIS_URL                (used when broadcast=redis)
 *   RELAY_ADMIN_TOKEN        (STRONGLY recommended; dev-only fallback if unset)
 *   RELAY_SECRETS_KEY        (64-hex or base64 of 32 bytes; dev-only fallback if unset)
 *   CLIENT_TOKEN_TTL_MS      (optional; default: none — client tokens forever)
 *   ENROLLMENT_TOKEN_TTL_MS  (default 900000 = 15 minutes)
 *   RELAY_ORPHAN_GRACE_MS    (grace before a dead runner's runs are ended; default 45000)
 *   RELAY_TLS_CERT_FILE      (PEM cert path; serve HTTPS/WSS when set with the key)
 *   RELAY_TLS_KEY_FILE       (PEM key path; must be set together with the cert)
 *   RELAY_TRUST_PROXY        (1 = TLS terminates upstream; trust X-Forwarded-For)
 *   RELAY_ALLOW_INSECURE     (1 = permit plaintext on a routable host; loud warning)
 *   RELAY_CORS_ORIGINS       (comma-separated Origin allowlist; default: reflect any)
 *   RELAY_RATE_LIMIT_MAX     (per-IP requests per window on auth surfaces; default 60)
 *   RELAY_RATE_LIMIT_WINDOW_MS (rate-limit window; default 60000)
 *   RELAY_RATE_LIMIT_DISABLED  (1 = disable rate limiting entirely)
 *   RELAY_PUSH               (expo = enable push dispatch; default off)
 *   EXPO_PUSH_URL            (Expo Push endpoint; default exp.host; mock-able)
 *   EXPO_PUSH_ACCESS_TOKEN   (optional Expo push security token)
 *
 * NOTE: the routable-host exposure gate ({@link assertSafeToServe}) is enforced
 * at bind time by {@link RelayServer.start}, not here.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const adminFromEnv = str(env, "RELAY_ADMIN_TOKEN");
  const adminTokenIsDevDefault = adminFromEnv === undefined;
  const adminToken = adminFromEnv ?? devAdminToken();

  if (adminTokenIsDevDefault) {
    // A clear, one-line warning at load time. index.ts additionally prints the
    // resolved token so a dev can copy it; production MUST set RELAY_ADMIN_TOKEN.
    console.warn(
      "[control-relay] WARNING: RELAY_ADMIN_TOKEN is not set — using a " +
        "DETERMINISTIC dev-only admin token. Set RELAY_ADMIN_TOKEN before " +
        "deploying.",
    );
  }

  // Resolve the at-rest secrets key (warns internally on the dev fallback).
  const secrets = loadSecretsKey(env);

  const host = str(env, "HOST") ?? DEFAULTS.host;

  const googleClientIds = (str(env, "RELAY_GOOGLE_CLIENT_IDS") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  return {
    port: port(env, "PORT", DEFAULTS.port),
    host,
    hostIsRoutable: !isLoopbackHost(host),
    tls: parseTls(env),
    trustProxy: bool(env, "RELAY_TRUST_PROXY"),
    trustedProxyHops: Math.max(
      1,
      ms(env, "RELAY_TRUSTED_PROXY_HOPS", 1) ?? 1,
    ),
    allowInsecure: bool(env, "RELAY_ALLOW_INSECURE"),
    corsOrigins: parseCorsOrigins(env),
    rateLimit: parseRateLimit(env),
    push: parsePush(env),
    dbPath: path(env, "DB_PATH", DEFAULTS.dbPath),
    storage: enumStr(
      env,
      ["RELAY_STORAGE", "STORAGE"],
      ["sqlite", "postgres"] as const,
      DEFAULTS.storage,
    ),
    databaseUrl: str(env, "DATABASE_URL"),
    instanceId: str(env, "RELAY_INSTANCE_ID") ?? generateInstanceId(),
    broadcast: enumStr(
      env,
      ["RELAY_BROADCAST", "BROADCAST"],
      ["memory", "redis"] as const,
      DEFAULTS.broadcast,
    ),
    redisUrl: str(env, "REDIS_URL"),
    googleClientIds: googleClientIds,
    requirePairingCode:
      googleClientIds.length > 0 && !isFalsey(str(env, "RELAY_REQUIRE_PAIRING_CODE")),
    pairingTtlMs: ms(env, "RELAY_PAIRING_TTL_MS", DEFAULT_PAIRING_TTL_MS) ?? DEFAULT_PAIRING_TTL_MS,
    adminToken,
    adminTokenIsDevDefault,
    secretsKey: secrets.key,
    secretsKeyIsDevDefault: secrets.isDevDefault,
    clientTokenTtlMs: ms(env, "CLIENT_TOKEN_TTL_MS", undefined),
    enrollmentTokenTtlMs:
      ms(env, "ENROLLMENT_TOKEN_TTL_MS", DEFAULTS.enrollmentTokenTtlMs) ??
      DEFAULTS.enrollmentTokenTtlMs,
    orphanGraceMs:
      ms(env, "RELAY_ORPHAN_GRACE_MS", DEFAULTS.orphanGraceMs) ??
      DEFAULTS.orphanGraceMs,
    protocolVersion: PROTOCOL_VERSION,
  };
}

/* -------------------------------------------------------------------------- */
/*  Storage factory                                                           */
/* -------------------------------------------------------------------------- */

/**
 * Construct the {@link StorageAdapter} selected by {@link Config.storage}
 * WITHOUT opening the schema — the caller is responsible for `await
 * storage.init()` at boot (and `await storage.close()` at shutdown).
 *
 * - `"sqlite"`  → {@link SqliteStorage} over {@link Config.dbPath}.
 * - `"postgres"`→ {@link PostgresStorage} over {@link Config.databaseUrl}
 *   (throws if `DATABASE_URL` is unset).
 */
export function createStorage(config: Config): StorageAdapter {
  if (config.storage === "postgres") {
    if (config.databaseUrl === undefined) {
      throw new Error(
        "Storage is set to 'postgres' but DATABASE_URL is not set. " +
          "Set DATABASE_URL (e.g. postgres://user:pass@host:port/db) or use RELAY_STORAGE=sqlite.",
      );
    }
    return new PostgresStorage(config.databaseUrl);
  }
  return new SqliteStorage(config.dbPath);
}

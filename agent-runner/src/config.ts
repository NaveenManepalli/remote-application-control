/**
 * config.ts — runtime configuration for the Agent Runner.
 *
 * All configuration comes from environment variables with sane defaults, so
 * the runner boots with zero setup on the dev box. Paths are resolved to
 * absolute paths relative to the package root (portable across machines),
 * and are overridable via env.
 *
 * IMPORTANT (auth): we intentionally do NOT read or inject any Anthropic API
 * key here. The Claude Agent SDK auto-uses this machine's Claude Code login
 * (subscription / OAuth). Never set `options.env` downstream — that would
 * replace `process.env` and break inherited auth.
 */

import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { PermissionModeSchema, type PermissionMode } from "./protocol.js";

/** Fully-resolved, typed runtime configuration. */
export interface Config {
  /** TCP port for the REST + WebSocket server. */
  port: number;
  /** Bind address. Defaults to loopback — the runner is fronted by the relay. */
  host: string;
  /** Directory holding the project-registry JSON + per-run event logs. */
  dataDir: string;
  /** Location of the Phase-1 Setup Engine (drives "create project"). */
  setupEngineDir: string;
  /** Permission mode applied to a run when a command omits one. */
  defaultPermissionMode: PermissionMode;
  /**
   * Default-deny deadline (ms) for an UNANSWERED permission prompt. After this
   * long with no decision the prompt auto-denies, so an abandoned approval can't
   * pin a run (and its SDK subprocess) open forever. `0` = wait indefinitely.
   * Generous by default (30 min) so a human approving from a phone isn't rushed.
   */
  permissionTimeoutMs: number;
  /**
   * Text APPENDED to the `claude_code` system-prompt preset to shape how the
   * assistant NARRATES in chat — plain, non-technical updates, since the raw
   * technical detail is shown to the user on a separate "Technical Log" screen.
   * Only affects the prose replies; tool use is unchanged. Empty string disables
   * the append (raw/developer narration). Override via `RUNNER_ASSISTANT_PERSONA`.
   */
  assistantPersona: string;
}

/** Default plain-English persona appended to the system prompt (see Config). */
export const DEFAULT_ASSISTANT_PERSONA =
  "You are being driven through a chat app by someone who may not be technical. " +
  "Write your chat replies as short, plain-English updates — like keeping a " +
  "non-technical manager informed: say what you're about to do, what you found, " +
  "and what you did, in a sentence or two. Avoid code, file paths, command lines, " +
  "stack traces, and jargon in those replies; the full technical detail (every " +
  "command, file edit, and tool result) is shown to the user on a separate " +
  "Technical Log screen, so you don't need to repeat it there. Do your actual work " +
  "with tools exactly as normal — this only changes how you WRITE the chat updates.";

// Package root = one level up from this file's directory (src/ -> package).
const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// Repo root = one level up from the package (agent-runner/ -> repo).
const repoRoot = resolve(packageRoot, "..");

/** Baked-in defaults (used when the matching env var is unset/blank). */
export const DEFAULTS: Config = {
  port: 4600,
  host: "127.0.0.1",
  dataDir: resolve(packageRoot, ".runner-data"),
  setupEngineDir: resolve(repoRoot, "setup-engine"),
  defaultPermissionMode: "default",
  permissionTimeoutMs: 30 * 60 * 1000, // 30 minutes; 0 disables the timeout
  assistantPersona: DEFAULT_ASSISTANT_PERSONA,
};

/** Read a non-empty string env var, else `undefined`. */
function str(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const raw = env[key];
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** Parse a port env var, falling back to `fallback` on missing/invalid input. */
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

/** Parse a non-negative-integer (ms) env var; `fallback` on missing/invalid. */
function nonNegInt(
  env: NodeJS.ProcessEnv,
  key: string,
  fallback: number,
): number {
  const raw = str(env, key);
  if (raw === undefined) return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

/**
 * Load configuration from an environment (defaults to `process.env`).
 *
 * Recognised variables:
 *   PORT                     (default 4600)
 *   HOST                     (default 127.0.0.1)
 *   DATA_DIR                 (default <package>/.runner-data)
 *   SETUP_ENGINE_DIR         (default <repo>/setup-engine)
 *   DEFAULT_PERMISSION_MODE  (default "default"; must be a valid PermissionMode)
 *   PERMISSION_TIMEOUT_MS    (default 1800000 = 30 min; 0 = wait indefinitely)
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const modeRaw = str(env, "DEFAULT_PERMISSION_MODE");
  const parsedMode = PermissionModeSchema.safeParse(modeRaw);

  return {
    port: port(env, "PORT", DEFAULTS.port),
    host: str(env, "HOST") ?? DEFAULTS.host,
    dataDir: path(env, "DATA_DIR", DEFAULTS.dataDir),
    setupEngineDir: path(env, "SETUP_ENGINE_DIR", DEFAULTS.setupEngineDir),
    defaultPermissionMode: parsedMode.success
      ? parsedMode.data
      : DEFAULTS.defaultPermissionMode,
    permissionTimeoutMs: nonNegInt(
      env,
      "PERMISSION_TIMEOUT_MS",
      DEFAULTS.permissionTimeoutMs,
    ),
    // Unset -> the default plain-English persona; set to any text to override;
    // set to an empty/blank string to DISABLE the append (raw narration).
    assistantPersona:
      env.RUNNER_ASSISTANT_PERSONA !== undefined
        ? env.RUNNER_ASSISTANT_PERSONA.trim()
        : DEFAULTS.assistantPersona,
  };
}

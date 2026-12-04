#!/usr/bin/env node
/**
 * dev-cluster.mjs — documents (and can launch) a TWO-INSTANCE Control Relay
 * cluster for the Phase-5 multi-instance demo.
 *
 * Both instances share ONE Postgres (durable storage) and ONE Redis (the
 * cross-instance broadcaster), so a client attached to instance B can watch and
 * command a runner whose gateway socket is held by instance A:
 *
 *     instance A   PORT=4700   RELAY_INSTANCE_ID=relay-A ┐  shared Postgres (storage)
 *     instance B   PORT=4701   RELAY_INSTANCE_ID=relay-B ┘  shared Redis    (broadcast)
 *
 * Zero external dependencies — just `node:child_process`. Two modes:
 *
 *   node scripts/dev-cluster.mjs            # print the exact commands + env, then exit
 *   node scripts/dev-cluster.mjs print      #   (same as above)
 *   node scripts/dev-cluster.mjs spawn      # actually launch BOTH instances (Ctrl-C stops both)
 *   node scripts/dev-cluster.mjs up         #   (alias for spawn)
 *
 * Env overrides (all optional — sane Phase-5 defaults baked in):
 *   DATABASE_URL       default postgres://relay:relay@127.0.0.1:55432/relay
 *   REDIS_URL          default redis://127.0.0.1:6380
 *   RELAY_ADMIN_TOKEN  default dev-cluster-admin-token  (SHARED by both instances)
 *   PORT_A             default 4700
 *   PORT_B             default 4701
 *
 * The npm scripts (`start:pg`, `test:pg`) are intentionally env-AGNOSTIC
 * (`tsx src/index.ts`) because npm scripts can't set env vars cross-platform
 * (bash `VAR=x cmd` is not valid on Windows cmd/PowerShell). This helper is the
 * cross-platform way to supply that env: it injects the vars into each child's
 * environment via `child_process.spawn`, so nothing depends on shell syntax.
 */

import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

/* -------------------------------------------------------------------------- */
/*  Resolve paths + shared configuration                                      */
/* -------------------------------------------------------------------------- */

const scriptsDir = dirname(fileURLToPath(import.meta.url));
const packageRoot = resolve(scriptsDir, ".."); // control-relay/

const DATABASE_URL =
  process.env.DATABASE_URL ?? "postgres://relay:relay@127.0.0.1:55432/relay";
const REDIS_URL = process.env.REDIS_URL ?? "redis://127.0.0.1:6380";
// SHARED across both instances so a client token minted via either instance's
// admin endpoint is accepted by the other (admin token is config, not stored).
const ADMIN_TOKEN = process.env.RELAY_ADMIN_TOKEN ?? "dev-cluster-admin-token";
const PORT_A = process.env.PORT_A ?? "4700";
const PORT_B = process.env.PORT_B ?? "4701";

/** Env every instance shares (storage + broadcast + the one admin token). */
const sharedEnv = {
  RELAY_STORAGE: "postgres",
  DATABASE_URL,
  RELAY_BROADCAST: "redis",
  REDIS_URL,
  RELAY_ADMIN_TOKEN: ADMIN_TOKEN,
};

/** The two instances: same shared env, distinct instance id + port. */
const instances = [
  { label: "A", env: { ...sharedEnv, RELAY_INSTANCE_ID: "relay-A", PORT: PORT_A } },
  { label: "B", env: { ...sharedEnv, RELAY_INSTANCE_ID: "relay-B", PORT: PORT_B } },
];

/* -------------------------------------------------------------------------- */
/*  Pretty-print the exact commands (bash + PowerShell) for each instance     */
/* -------------------------------------------------------------------------- */

/** Order env keys deterministically for readable command lines. */
const ENV_ORDER = [
  "RELAY_STORAGE",
  "DATABASE_URL",
  "RELAY_BROADCAST",
  "REDIS_URL",
  "RELAY_ADMIN_TOKEN",
  "RELAY_INSTANCE_ID",
  "PORT",
];

function orderedEntries(env) {
  return ENV_ORDER.filter((k) => k in env).map((k) => [k, env[k]]);
}

/** `VAR=val VAR2=val2 … npm start` (bash / sh). */
function bashCommand(env) {
  const prefix = orderedEntries(env)
    .map(([k, v]) => `${k}=${v}`)
    .join(" ");
  return `${prefix} npm start`;
}

/** `$env:VAR="val"; … npm start` (PowerShell). */
function powershellCommand(env) {
  const prefix = orderedEntries(env)
    .map(([k, v]) => `$env:${k}="${v}"`)
    .join("; ");
  return `${prefix}; npm start`;
}

function printPlan() {
  console.log("Control Relay — two-instance cluster (Phase 5)\n");
  console.log("Shared backing services (start these first — see the Docker one-liners in README):");
  console.log(`  Postgres  ${DATABASE_URL}`);
  console.log(`  Redis     ${REDIS_URL}`);
  console.log(`  admin     ${ADMIN_TOKEN}   (RELAY_ADMIN_TOKEN — shared by BOTH instances)\n`);

  for (const inst of instances) {
    const port = inst.env.PORT;
    console.log(`── instance ${inst.label}  (RELAY_INSTANCE_ID=${inst.env.RELAY_INSTANCE_ID}, http://127.0.0.1:${port}) ──`);
    console.log(`  run this from ${packageRoot} in its OWN terminal.\n`);
    console.log("  bash / sh:");
    console.log(`    ${bashCommand(inst.env)}\n`);
    console.log("  PowerShell:");
    console.log(`    ${powershellCommand(inst.env)}\n`);
  }

  console.log("Or launch both here (Ctrl-C stops both):");
  console.log("  node scripts/dev-cluster.mjs spawn\n");
  console.log("What it proves: mint a client token on instance B (POST http://127.0.0.1:" + PORT_B +
    "/admin/client-tokens),");
  console.log("enroll a runner that dials instance A, then subscribe + send a command from B. The");
  console.log("command is routed A←B over Redis (relay:route) to the owning instance, and A's runner");
  console.log("events fan back out to B's subscriber over Redis (relay:events) — one shared Postgres");
  console.log("log underneath. The client/runner WIRE PROTOCOL is unchanged.");
}

/* -------------------------------------------------------------------------- */
/*  Spawn both instances (cross-platform: env via spawn, no shell VAR=x)      */
/* -------------------------------------------------------------------------- */

/** Prefix every line of a child stream with `[label]` for readable interleaving. */
function prefixStream(stream, prefix) {
  let buf = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => {
    buf += chunk;
    const lines = buf.split("\n");
    buf = lines.pop() ?? "";
    for (const line of lines) console.log(`${prefix} ${line}`);
  });
  stream.on("end", () => {
    if (buf.length > 0) console.log(`${prefix} ${buf}`);
  });
}

function spawnCluster() {
  console.log("Launching two-instance cluster (Ctrl-C to stop both)…\n");
  printPlan();
  console.log("\n" + "─".repeat(72) + "\n");

  const children = [];
  let exited = 0;

  for (const inst of instances) {
    const prefix = `[${inst.label}]`;
    // Spawn `node --import tsx src/index.ts` directly (not npm/tsx wrappers) so
    // there is no `.cmd`/`.bat` shell-resolution quirk on Windows. Env is merged
    // into the child's environment — nothing relies on shell VAR=x syntax.
    const child = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
      cwd: packageRoot,
      env: { ...process.env, ...inst.env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    prefixStream(child.stdout, prefix);
    prefixStream(child.stderr, prefix);
    child.on("exit", (code, signal) => {
      console.log(`${prefix} exited (code=${code ?? "null"} signal=${signal ?? "null"})`);
      exited += 1;
      if (exited === instances.length) process.exit(code ?? 0);
    });
    child.on("error", (err) => {
      console.error(`${prefix} failed to start:`, err);
    });
    children.push(child);
  }

  // Ctrl-C / termination → forward to both children for a graceful shutdown.
  const stop = (signal) => {
    console.log(`\nStopping cluster (${signal})…`);
    for (const c of children) c.kill("SIGINT");
  };
  process.on("SIGINT", () => stop("SIGINT"));
  process.on("SIGTERM", () => stop("SIGTERM"));
}

/* -------------------------------------------------------------------------- */
/*  Entrypoint                                                                */
/* -------------------------------------------------------------------------- */

const mode = (process.argv[2] ?? "print").toLowerCase();
if (mode === "spawn" || mode === "up" || mode === "run") {
  spawnCluster();
} else {
  printPlan();
}

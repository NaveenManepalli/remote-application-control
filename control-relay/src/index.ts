/**
 * index.ts — the Control Relay ENTRYPOINT (`npm start`).
 *
 * Loads configuration, builds the durable storage selected by config (sqlite or
 * postgres, via {@link createStorage}), starts the REST + WebSocket server
 * (which awaits `storage.init()`), prints the three reachable URLs plus operator
 * details, and wires graceful shutdown on SIGINT / SIGTERM.
 *
 * The ADMIN token is printed ONLY when it is the dev-only default (no
 * `RELAY_ADMIN_TOKEN` set) so a developer can copy it; in production the operator
 * supplies it and it is never echoed.
 */

import { loadConfig, createStorage } from "./config.js";
import { createBroadcaster } from "./broadcaster.js";
import { RelayServer } from "./server.js";

async function main(): Promise<void> {
  const config = loadConfig();

  // Build the storage backend selected by config (NOT yet opened — the server's
  // start() awaits storage.init()). Injecting it makes ownership explicit: we
  // built it, so we close it on shutdown.
  const storage = createStorage(config);

  // Build the cross-instance fan-out transport selected by config (memory =
  // single-instance no-op; redis = shared pub/sub). We own its lifecycle: start
  // it before wiring it into the server, and close it on shutdown.
  const broadcaster = createBroadcaster(config);
  const server = new RelayServer({ config, storage, broadcaster });
  await broadcaster.start();

  const { url, wsUrl, runnerWsUrl } = await server.start();

  console.log("");
  console.log(`Control Relay listening on ${url}`);
  console.log(`  REST      ${url}/health   (GET /projects, POST /projects/:id/messages, …)`);
  console.log(`  client WS ${wsUrl}        (subscribe to a project's RunnerEvent stream)`);
  console.log(`  runner WS ${runnerWsUrl}    (runners dial in here: enroll / hello)`);
  console.log(`  storage   ${config.storage}`);
  if (config.storage === "sqlite") {
    console.log(`  DB        ${config.dbPath}`);
  }
  console.log(`  broadcast ${config.broadcast}`);
  if (config.broadcast === "redis") {
    console.log(`  Redis     ${config.redisUrl ?? "(unset)"}`);
  }
  console.log(`  instance  ${config.instanceId}`);
  console.log(
    `  transport ${config.tls !== undefined ? "TLS (https/wss)" : config.trustProxy ? "plaintext (TLS at upstream proxy)" : "plaintext (http/ws)"}` +
      `  ·  bind ${config.hostIsRoutable ? "ROUTABLE" : "loopback"}` +
      `  ·  CORS ${config.corsOrigins !== undefined ? `allowlist(${config.corsOrigins.length})` : "reflect-any"}` +
      `  ·  rate-limit ${config.rateLimit.enabled ? `${config.rateLimit.maxPerWindow}/${Math.round(config.rateLimit.windowMs / 1000)}s` : "off"}` +
      `  ·  push ${config.push.enabled ? config.push.provider : "off"}`,
  );
  if (config.adminTokenIsDevDefault) {
    console.log("");
    console.log(`  ADMIN token (dev only): ${config.adminToken}`);
    console.log("  ^ set RELAY_ADMIN_TOKEN in production; this dev default is not a secret.");
  }
  if (config.secretsKeyIsDevDefault) {
    console.log("");
    console.log("  SECRETS key: DEV DEFAULT (deterministic, NOT secure)");
    console.log("  ^ set RELAY_SECRETS_KEY (64 hex chars or base64 of 32 bytes) in production;");
    console.log("    stored project secrets are not protected under the dev key.");
  }
  console.log("");
  console.log("Next: in another terminal, drive the relay end-to-end with:  npm run web-client");
  console.log("");

  // Graceful shutdown — close the server (gateways + HTTP) and storage, then exit.
  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n${signal} received — shutting down…`);
    server
      .close()
      .then(() => broadcaster.close())
      .then(() => storage.close())
      .then(() => {
        process.exit(0);
      })
      .catch((err) => {
        console.error("Error during shutdown:", err);
        process.exit(1);
      });
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error("Control Relay failed to start:", err);
  process.exit(1);
});

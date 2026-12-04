/**
 * index.ts — the Agent Runner ENTRYPOINT (`npm start`).
 *
 * Loads configuration, starts the REST + WebSocket control server, prints the
 * listening URL(s) + a hint to run the demo, and wires graceful shutdown on
 * SIGINT / SIGTERM.
 *
 * Auth note: no `ANTHROPIC_API_KEY` is read or injected anywhere — the Claude
 * Agent SDK inherits this machine's Claude Code login. See config.ts.
 */

import { loadConfig } from "./config.js";
import { RunnerServer } from "./server.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const server = new RunnerServer({ config });

  const { url } = await server.listen();
  const wsUrl = `${url.replace(/^http/, "ws")}/ws`;

  console.log("");
  console.log(`Agent Runner listening on ${url}`);
  console.log(`  REST   ${url}/health   (GET /projects, POST /projects/:id/messages, …)`);
  console.log(`  WS     ${wsUrl}        (subscribe to a project's RunnerEvent stream)`);
  console.log(`  data   ${config.dataDir}`);
  console.log("");
  console.log("Next: in another terminal, drive a run end-to-end with:  npm run demo");
  console.log("");

  // Graceful shutdown — close live sessions + the server, then exit.
  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n${signal} received — shutting down…`);
    server
      .close()
      .then(() => process.exit(0))
      .catch((err) => {
        console.error("Error during shutdown:", err);
        process.exit(1);
      });
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error("Agent Runner failed to start:", err);
  process.exit(1);
});

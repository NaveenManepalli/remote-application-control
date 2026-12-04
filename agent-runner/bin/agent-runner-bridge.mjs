#!/usr/bin/env node
// agent-runner-bridge — thin launcher for the runner-side Relay Bridge.
//
// Mirrors bin/agent-runner.mjs. Two ways to run, picked automatically:
//   1. If a compiled build exists (dist/src/relay-bridge.js), import it and call
//      its exported `main()` in-process (fast, no dev toolchain needed).
//   2. Otherwise run the TypeScript source (src/relay-bridge.ts) through `tsx`
//      (a devDependency), so it works straight from a checkout with no build step.
//
// There is intentionally no runtime dependency here — only Node built-ins. The
// `tsx` fallback is spawned as a child process so its loader stays out of the
// launcher's own module graph. The bridge itself needs only Node built-ins + `ws`.

import { existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, resolve } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const distEntry = resolve(root, "dist", "src", "relay-bridge.js");
const srcEntry = resolve(root, "src", "relay-bridge.ts");

if (existsSync(distEntry)) {
  // Compiled build available — run in-process via its exported main().
  const mod = await import(pathToFileURL(distEntry).href);
  if (typeof mod.main === "function") {
    await mod.main();
  } else {
    console.error("agent-runner-bridge: dist/src/relay-bridge.js has no main() export.");
    process.exit(1);
  }
} else {
  // No build — run the TS source through tsx's Node loader.
  const child = spawn(
    process.execPath,
    ["--import", "tsx", srcEntry, ...process.argv.slice(2)],
    { stdio: "inherit", cwd: root },
  );
  child.on("exit", (code) => process.exit(code ?? 0));
  child.on("error", (err) => {
    console.error(
      "agent-runner-bridge: could not start tsx. Run `npm install` first, or build with `npm run build`.\n",
      err,
    );
    process.exit(1);
  });
}

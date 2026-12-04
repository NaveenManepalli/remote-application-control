#!/usr/bin/env node
// control-relay — thin launcher for the Control Relay server.
//
// Two ways to run, picked automatically (mirrors agent-runner/bin):
//   1. If a compiled build exists (dist/src/index.js), import and run it
//      in-process (fast, no dev toolchain needed).
//   2. Otherwise fall back to running the TypeScript source (src/index.ts)
//      through `tsx` (a devDependency), so it works straight from a checkout with
//      no build step.
//
// There is intentionally no runtime dependency here — only Node built-ins. The
// `tsx` fallback is spawned as a child process so its loader stays out of the
// launcher's own module graph.

import { existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, resolve } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const distEntry = resolve(root, "dist", "src", "index.js");
const srcEntry = resolve(root, "src", "index.ts");

if (existsSync(distEntry)) {
  // Compiled build available — run in-process. index.js reads config from env.
  await import(pathToFileURL(distEntry).href);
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
      "control-relay: could not start tsx. Run `npm install` first, or build with `npm run build`.\n",
      err,
    );
    process.exit(1);
  });
}

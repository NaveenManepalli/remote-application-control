/**
 * app-server.test.ts — the dev-server port sniffer (src/app-server.ts).
 *
 * The manager reads the bound port out of a dev server's startup banner. This
 * guards the reliable cases AND the false positives (a duration is not a port).
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { sniffPort, parseProcs, resolveRuns, resolveStaticRun } from "../src/app-server.js";

/** Make a temp dir with a package.json carrying the given scripts. */
function pkgDir(root: string, name: string, scripts: Record<string, string>): string {
  const dir = name ? join(root, name) : root;
  if (name) mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: name || "root", version: "1.0.0", scripts }),
  );
  return dir;
}

test("resolveRuns: a root 'dev' script wins (single-app)", () => {
  const root = mkdtempSync(join(tmpdir(), "rac-rr-"));
  pkgDir(root, "", { dev: "vite" });
  assert.deepEqual(resolveRuns(root), [
    { dir: root, cmd: "npm run dev", label: "npm run dev" },
  ]);
});

test("resolveRuns: no root script → starts each sub-app's 'dev' (monorepo web + api)", () => {
  const root = mkdtempSync(join(tmpdir(), "rac-rr-"));
  pkgDir(root, "web", { dev: "next dev" });
  pkgDir(root, "api", { dev: "tsx watch src/server.ts" });
  pkgDir(root, "testing", { test: "playwright test" }); // no dev → skipped
  mkdirSync(join(root, "node_modules"), { recursive: true }); // skipped

  const runs = resolveRuns(root);
  const dirs = runs.map((r) => r.cmd + "@" + r.dir.split(/[\\/]/).pop()).sort();
  assert.deepEqual(dirs, ["npm run dev@api", "npm run dev@web"]);
  assert.ok(!runs.some((r) => r.dir.endsWith("testing")), "the testing folder is not started");
});

test("resolveRuns: nothing runnable → empty (caller errors)", () => {
  const root = mkdtempSync(join(tmpdir(), "rac-rr-"));
  pkgDir(root, "docs", { build: "typedoc" }); // no dev anywhere
  assert.deepEqual(resolveRuns(root), []);
});

test("resolveStaticRun: a static site (index.html, no dev script) is served (flappy-bird case)", () => {
  const root = mkdtempSync(join(tmpdir(), "rac-static-"));
  // Mirrors naveedapp: web/flappy-bird/index.html, no package.json anywhere.
  const game = join(root, "web", "flappy-bird");
  mkdirSync(game, { recursive: true });
  writeFileSync(join(game, "index.html"), "<html><body>flap</body></html>");

  assert.deepEqual(resolveRuns(root), [], "no dev script → resolveRuns empty");
  const run = resolveStaticRun(root);
  assert.ok(run, "an index.html is found and served");
  assert.match(run!.cmd, /static-server\.mjs/, "runs the bundled static server");
  assert.match(run!.cmd, /flappy-bird/, "…serving the folder that holds index.html");
  assert.match(run!.label, /^static:/);
});

test("resolveStaticRun: no index.html anywhere → undefined", () => {
  const root = mkdtempSync(join(tmpdir(), "rac-static-"));
  writeFileSync(join(root, "README.md"), "# nothing to serve");
  assert.equal(resolveStaticRun(root), undefined);
});

test("sniffPort extracts the port from real dev-server banners", () => {
  assert.equal(sniffPort("Local: http://localhost:3000"), 3000); // CRA / Vite
  assert.equal(sniffPort("  ➜  Local:   http://localhost:5173/"), 5173); // Vite
  assert.equal(sniffPort("ready - started server on 0.0.0.0:3000, url: http://localhost:3000"), 3000); // Next
  assert.equal(sniffPort("Server listening on port 8080"), 8080);
  assert.equal(sniffPort("App running at port: 4321"), 4321);
  assert.equal(sniffPort("http://127.0.0.1:4600/"), 4600);
});

test("parseProcs normalizes the PowerShell JSON (array, single-object, empty, junk)", () => {
  // An array of results.
  assert.deepEqual(
    parseProcs('[{"pid":100,"ports":[3000,8088]},{"pid":200,"ports":[5173]}]'),
    [{ pid: 100, ports: [3000, 8088] }, { pid: 200, ports: [5173] }],
  );
  // PowerShell emits a BARE OBJECT (not an array) for a single result.
  assert.deepEqual(parseProcs('{"pid":100,"ports":[3000]}'), [{ pid: 100, ports: [3000] }]);
  // Empty / whitespace → nothing.
  assert.deepEqual(parseProcs(""), []);
  assert.deepEqual(parseProcs("   \n"), []);
  // Malformed JSON → [] (never throws).
  assert.deepEqual(parseProcs("not json"), []);
  // Invalid pid / out-of-range ports are filtered.
  assert.deepEqual(
    parseProcs('[{"pid":0,"ports":[3000]},{"pid":300,"ports":[70000,4000,"x"]}]'),
    [{ pid: 300, ports: [4000] }],
  );
});

test("sniffPort does NOT mistake a duration / version for a port", () => {
  assert.equal(sniffPort("listening, took 1200ms"), undefined);
  assert.equal(sniffPort("compiled successfully in 3200ms"), undefined);
  assert.equal(sniffPort("webpack 5.3.2 compiled"), undefined);
  assert.equal(sniffPort("VITE v5.0.0 ready in 320 ms"), undefined);
  assert.equal(sniffPort("transport ready 3000"), undefined); // \bport boundary: not "transport"
  assert.equal(sniffPort("just some log line"), undefined);
});

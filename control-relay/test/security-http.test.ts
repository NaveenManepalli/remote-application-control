/**
 * security-http.test.ts — the FIRST HTTP-level integration test: boots a real
 * {@link RelayServer} on an ephemeral loopback port and drives it over `fetch`.
 *
 * Covers the exposure-gate slice end-to-end through the real server + gateways:
 *   - `/health` is open (no auth),
 *   - CORS uses the allowlist (allowed Origin echoed; others omitted),
 *   - `/admin/*` is rate-limited per IP (429 with Retry-After after the budget),
 *   - a routable bind with dev-default secrets is refused BEFORE it binds.
 *
 * (Also lays the groundwork for the SEC-6 follow-up: HTTP-level authz tests.)
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { loadConfig, type Config } from "../src/config.js";
import { SqliteStorage } from "../src/db.js";
import { RelayServer } from "../src/server.js";

const HERE = dirname(fileURLToPath(import.meta.url));

/** GET over HTTPS accepting the self-signed test cert. */
function httpsGet(url: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpsRequest(url, { rejectUnauthorized: false }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

/** Send a raw WS-upgrade request; resolve with the HTTP status (101 on success). */
function wsUpgrade(base: string, path: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const u = new URL(path, base);
    const req = httpRequest({
      hostname: u.hostname,
      port: Number(u.port),
      path: u.pathname,
      headers: {
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
        "sec-websocket-version": "13",
      },
    });
    req.on("upgrade", (_res, socket) => {
      socket.destroy();
      resolve(101);
    });
    req.on("response", (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", reject);
    req.end();
  });
}

async function boot(env: Record<string, string | undefined>): Promise<{
  server: RelayServer;
  base: string;
  adminToken: string;
}> {
  // Ephemeral port (0) so tests never collide; loopback host keeps the gate a no-op.
  const config: Config = { ...loadConfig(env as NodeJS.ProcessEnv), port: 0 };
  const storage = new SqliteStorage(":memory:");
  const server = new RelayServer({ config, storage });
  await server.start();
  const addr = server.http.address() as AddressInfo;
  return { server, base: `http://127.0.0.1:${addr.port}`, adminToken: config.adminToken };
}

/** POST/DELETE/GET JSON helper returning {status, body}. */
async function api(
  base: string,
  method: string,
  path: string,
  token: string,
  body?: unknown,
): Promise<{ status: number; body: any }> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let parsed: any;
  try { parsed = text.length ? JSON.parse(text) : {}; } catch { parsed = text; }
  return { status: res.status, body: parsed };
}

test("health open · CORS allowlist enforced · admin rate-limited", async () => {
  const { server, base } = await boot({
    RELAY_RATE_LIMIT_MAX: "3",
    RELAY_CORS_ORIGINS: "https://app.example.com",
  });
  try {
    // /health is open (no auth).
    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200);

    // CORS allowlist: the allowed Origin is echoed…
    const allowed = await fetch(`${base}/health`, {
      headers: { origin: "https://app.example.com" },
    });
    assert.equal(
      allowed.headers.get("access-control-allow-origin"),
      "https://app.example.com",
    );
    // …a non-allowlisted Origin gets NO allow-origin header (browser blocks it).
    const denied = await fetch(`${base}/health`, {
      headers: { origin: "https://evil.example.com" },
    });
    assert.equal(denied.headers.get("access-control-allow-origin"), null);

    // /admin/* is throttled BEFORE the token check: 3 hits allowed (each 401 for
    // the wrong token), the 4th is rate-limited (429 + Retry-After).
    const hitAdmin = (): Promise<Response> =>
      fetch(`${base}/admin/client-tokens`, {
        method: "POST",
        headers: {
          authorization: "Bearer definitely-wrong",
          "content-type": "application/json",
        },
        body: "{}",
      });
    const r1 = await hitAdmin();
    const r2 = await hitAdmin();
    const r3 = await hitAdmin();
    const r4 = await hitAdmin();
    assert.equal(r1.status, 401, "1st admin attempt: wrong token → 401");
    assert.equal(r2.status, 401);
    assert.equal(r3.status, 401);
    assert.equal(r4.status, 429, "4th attempt exceeds the rate limit → 429");
    assert.ok(r4.headers.get("retry-after"), "429 carries Retry-After");
  } finally {
    await server.close();
  }
});

test("serves TLS (https/wss) when a cert + key are configured", async () => {
  const config: Config = {
    ...loadConfig({
      RELAY_TLS_CERT_FILE: join(HERE, "fixtures", "tls", "cert.pem"),
      RELAY_TLS_KEY_FILE: join(HERE, "fixtures", "tls", "key.pem"),
    }),
    port: 0,
  };
  const storage = new SqliteStorage(":memory:");
  const server = new RelayServer({ config, storage });
  const addr = await server.start();
  try {
    // The advertised URLs reflect the real transport.
    assert.ok(addr.url.startsWith("https://"), `url should be https: ${addr.url}`);
    assert.ok(addr.wsUrl.startsWith("wss://"), `wsUrl should be wss: ${addr.wsUrl}`);
    // …and the server actually speaks TLS.
    const port = (server.http.address() as AddressInfo).port;
    const { status, body } = await httpsGet(`https://127.0.0.1:${port}/health`);
    assert.equal(status, 200);
    assert.match(body, /"ok":true/);
  } finally {
    await server.close();
  }
});

test("/ws upgrade is rate-limited per IP (401 within budget, then 429)", async () => {
  const { server, base } = await boot({ RELAY_RATE_LIMIT_MAX: "2" });
  try {
    // No token ⇒ 401 while within budget; the 3rd upgrade trips the limiter → 429.
    const s1 = await wsUpgrade(base, "/ws");
    const s2 = await wsUpgrade(base, "/ws");
    const s3 = await wsUpgrade(base, "/ws");
    assert.equal(s1, 401, "1st /ws upgrade: no token → 401");
    assert.equal(s2, 401);
    assert.equal(s3, 429, "3rd /ws upgrade exceeds the limit → 429");
  } finally {
    await server.close();
  }
});

test("POST /projects: member is 403, admin passes the gate → 503 no_runner, bad body → 400", async () => {
  const { server, base, adminToken } = await boot({});
  try {
    // Mint a MEMBER token in the default team (admin may manage any team).
    const minted = await api(base, "POST", "/teams/team_default/tokens", adminToken, {
      role: "member",
      label: "collab",
    });
    assert.equal(minted.status, 201);
    const memberToken: string = minted.body.token;

    // A member may NOT create a project (structural change → admin+).
    const asMember = await api(base, "POST", "/projects", memberToken, {
      name: "Acme Notes",
      idea: "a notes app",
    });
    assert.equal(asMember.status, 403, "member cannot create a project");
    assert.equal(asMember.body.code, "forbidden");

    // An admin/owner (the ADMIN token acts as default-team owner) passes the gate;
    // with NO runner online for the team, the hub reports no_runner → 503 (proving
    // the route reaches hub.createProject, not a 404 / role failure).
    const asAdmin = await api(base, "POST", "/projects", adminToken, {
      name: "Acme Notes",
      idea: "a notes app",
    });
    assert.equal(asAdmin.status, 503, "no online runner for the team");
    assert.equal(asAdmin.body.code, "no_runner");

    // A malformed body (missing name) is a 400 before any runner selection.
    const badBody = await api(base, "POST", "/projects", adminToken, { idea: "x" });
    assert.equal(badBody.status, 400);
    assert.equal(badBody.body.code, "invalid_body");
  } finally {
    await server.close();
  }
});

test("/devices: register, cross-team hijack is blocked (409), delete leaks no existence", async () => {
  const { server, base, adminToken } = await boot({});
  const TOK = "ExponentPushToken[victim-device]";
  try {
    // Admin acts as the DEFAULT team → register a device token.
    const reg = await api(base, "POST", "/devices", adminToken, { token: TOK, platform: "ios" });
    assert.equal(reg.status, 201, "device registered");

    // A SECOND team (bootstrapped) must NOT be able to claim the same token.
    const team = await api(base, "POST", "/admin/teams", adminToken, { name: "Team B" });
    assert.equal(team.status, 201);
    const bToken: string = team.body.ownerToken;

    const hijack = await api(base, "POST", "/devices", bToken, { token: TOK });
    assert.equal(hijack.status, 409, "cross-team token claim is rejected");

    // DELETE by the other team is an oracle-free no-op 200 (same as an unknown
    // token) — it must NOT reveal that the token exists under another tenant.
    const delOther = await api(base, "DELETE", `/devices/${encodeURIComponent(TOK)}`, bToken);
    const delUnknown = await api(base, "DELETE", `/devices/${encodeURIComponent("ExponentPushToken[nope]")}`, bToken);
    assert.equal(delOther.status, 200);
    assert.equal(delUnknown.status, 200);
    assert.deepEqual(delOther.body, delUnknown.body, "cross-team and unknown are indistinguishable");

    // The victim's token still belongs to the default team (owner can delete it).
    const delOwn = await api(base, "DELETE", `/devices/${encodeURIComponent(TOK)}`, adminToken);
    assert.equal(delOwn.status, 200);
  } finally {
    await server.close();
  }
});

test("a routable bind with dev-default secrets is refused before binding", async () => {
  const config: Config = { ...loadConfig({ HOST: "0.0.0.0" }), port: 0 };
  const storage = new SqliteStorage(":memory:");
  const server = new RelayServer({ config, storage });
  // assertSafeToServe runs BEFORE any I/O, so start() rejects without ever binding.
  await assert.rejects(server.start(), /routable host/i);
  await storage.close(); // nothing bound; release the injected in-memory DB
});

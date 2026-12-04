/**
 * server.ts — the Control Relay's single network endpoint.
 *
 * One `node:http` server carries BOTH peer populations, split by URL path on the
 * WebSocket upgrade:
 *
 *   • `GET /runner` → {@link RunnerGateway} — runners dial in here.
 *   • `GET /ws`     → {@link ClientGateway} — clients open their event stream here.
 *   • everything else (REST) → {@link ClientGateway.handleHttp}.
 *
 * This module is the COMPOSITION ROOT. It constructs the durable storage and the
 * service layer built on it — {@link AuthService}, {@link ProjectRegistry},
 * {@link EventStore}, {@link PermissionTracker}, {@link Hub} — and injects them
 * into the two gateways. Nothing above this layer knows how the pieces are wired.
 *
 * Lifecycle: {@link RelayServer.start} binds the listener and returns the three
 * URLs (REST, client WS, runner WS); {@link RelayServer.close} tears down the
 * gateways (terminating live sockets), the HTTP server, and — when the server
 * created it — the storage handle.
 */

import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { readFileSync } from "node:fs";
import type { Duplex } from "node:stream";

import { assertSafeToServe, createStorage, type Config } from "./config.js";
import type { StorageAdapter } from "./db.js";
import { SecretsCrypto, decryptSecrets } from "./crypto-secrets.js";
import { RateLimiter } from "./rate-limit.js";
import { PushDispatcher, ExpoPushProvider } from "./push.js";
import { InMemoryBroadcaster, type Broadcaster } from "./broadcaster.js";
import { AuthService } from "./auth.js";
import { ProjectRegistry } from "./registry.js";
import { EventStore } from "./eventstore.js";
import { PermissionTracker } from "./permissions.js";
import { Hub } from "./hub.js";
import { ClientGateway } from "./client-gateway.js";
import { RunnerGateway } from "./runner-gateway.js";

/* -------------------------------------------------------------------------- */
/*  Construction options + start result                                        */
/* -------------------------------------------------------------------------- */

export interface RelayServerOptions {
  config: Config;
  /**
   * Durable storage. Injectable for tests (e.g. `new SqliteStorage(":memory:")`).
   * When omitted the server builds one with {@link createStorage} (sqlite or
   * postgres per {@link Config.storage}) and OWNS its lifecycle (closes it on
   * {@link close}). Either way {@link start} calls `await storage.init()`.
   */
  storage?: StorageAdapter;
  /**
   * Cross-instance fan-out transport, injected into the {@link Hub}. When omitted
   * the server uses an {@link InMemoryBroadcaster} (single-instance: no
   * cross-instance hops). The caller (index.ts) owns the broadcaster's lifecycle
   * — `start()` at boot and `close()` at shutdown — so the server neither starts
   * nor closes it; it only wires it into the hub.
   */
  broadcaster?: Broadcaster;
}

/** The URLs a started relay is reachable on. */
export interface RelayAddress {
  /** `http://host:port` — the REST base. */
  url: string;
  /** `ws://host:port/ws` — the client event-stream WebSocket. */
  wsUrl: string;
  /** `ws://host:port/runner` — the runner dial-in WebSocket. */
  runnerWsUrl: string;
}

/* -------------------------------------------------------------------------- */
/*  RelayServer                                                                */
/* -------------------------------------------------------------------------- */

/**
 * The relay's HTTP + WebSocket server. Construct it, then {@link start}.
 *
 * ```ts
 * const server = new RelayServer({ config: loadConfig() });
 * const { url, wsUrl, runnerWsUrl } = await server.start();
 * // … later:
 * await server.close();
 * ```
 */
export class RelayServer {
  /** The underlying HTTP server (also carries both WS upgrades). */
  readonly http: HttpServer;

  private readonly config: Config;
  private readonly storage: StorageAdapter;
  /** `true` when this server created (and must therefore close) the storage. */
  private readonly ownsStorage: boolean;

  private readonly hub: Hub;
  private readonly clientGateway: ClientGateway;
  private readonly runnerGateway: RunnerGateway;
  /** Shared per-instance limiter for auth surfaces (undefined when disabled). */
  private readonly rateLimiter?: RateLimiter;

  constructor(options: RelayServerOptions) {
    this.config = options.config;

    // ---- durable storage ----
    // Built here but NOT opened; start() awaits storage.init() (postgres needs
    // an async connect; sqlite's schema is created in its constructor anyway).
    this.ownsStorage = options.storage === undefined;
    this.storage = options.storage ?? createStorage(this.config);

    // ---- service layer (all built on the one storage adapter) ----
    const auth = new AuthService(this.storage, this.config);
    const registry = new ProjectRegistry(this.storage, this.config.instanceId);
    const eventstore = new EventStore(this.storage);
    const permissions = new PermissionTracker(this.storage);

    // At-rest secret crypto, keyed by config.secretsKey. ONE instance shared by
    // the hub's inject-on-command path and the gateway's write-secret path (both
    // hold the same key). The hub gets a RESOLVER closure — it decrypts a
    // project's stored ciphertext into a {name:value} map ONLY on the instance
    // that owns the runner, right before the local send. Secrets therefore never
    // cross the cross-instance bus in plaintext, and the key stays in this layer.
    const secretsCrypto = new SecretsCrypto(this.config.secretsKey);
    const storage = this.storage;
    const resolveSecrets = async (
      projectId: string,
    ): Promise<Record<string, string> | undefined> => {
      const ciphertexts = await storage.getSecretsCiphertext(projectId);
      if (ciphertexts.length === 0) return undefined;
      // SEC-10: isolate per-secret decrypt failures so one stale/undecryptable
      // secret can't hard-fail EVERY command for the project. Skipped names are
      // logged (never the value/ciphertext); the run proceeds with the rest.
      const skipped: string[] = [];
      const out = decryptSecrets(ciphertexts, secretsCrypto, (name) =>
        skipped.push(name),
      );
      if (skipped.length > 0) {
        console.warn(
          `[control-relay] secrets: skipped ${skipped.length} undecryptable ` +
            `secret(s) for project ${projectId} (a rotated RELAY_SECRETS_KEY ` +
            `without re-encrypt? see SEC-7). Re-set: ${skipped.join(", ")}`,
        );
      }
      // Omit the field entirely when nothing decrypted (project stays driveable).
      return Object.keys(out).length > 0 ? out : undefined;
    };

    // Push notifications (opt-in via RELAY_PUSH=expo). The dispatcher fans a push
    // to a team's registered devices when a run needs approval or finishes. Built
    // only when enabled; otherwise the hub gets no hook and nothing is dispatched.
    const pushDispatcher = this.config.push.enabled
      ? new PushDispatcher({
          provider: new ExpoPushProvider(
            this.config.push.expoPushUrl,
            this.config.push.expoAccessToken,
          ),
          projectTeamId: (projectId) => registry.projectTeamId(projectId),
          projectName: async (projectId) =>
            (await storage.getProject(projectId))?.name,
          listDevices: (teamId) => storage.listDevicesByTeam(teamId),
          removeDevice: async (token) => {
            await storage.deleteDevice(token);
          },
          log: (msg) => console.warn(`[control-relay] push: ${msg}`),
        })
      : undefined;

    // The broadcaster carries cross-instance fan-out (default: single-instance
    // no-op). The hub wires its own onRemoteEvent/onRouted/onReply subscriptions
    // from it in its constructor; index.ts owns start()/close().
    const broadcaster =
      options.broadcaster ?? new InMemoryBroadcaster(this.config.instanceId);
    this.hub = new Hub(registry, eventstore, permissions, {
      instanceId: this.config.instanceId,
      broadcaster,
      secrets: resolveSecrets,
      orphanGraceMs: this.config.orphanGraceMs,
      ...(pushDispatcher !== undefined
        ? { onNotifiableEvent: (event) => pushDispatcher.notify(event) }
        : {}),
    });

    // ---- rate limiter (shared across the auth surfaces) ----
    // One per-instance limiter guards /admin/*, /ws, and /runner (SEC-4). Disabled
    // via RELAY_RATE_LIMIT_DISABLED; undefined ⇒ the gateways skip the check.
    this.rateLimiter = this.config.rateLimit.enabled
      ? new RateLimiter({
          windowMs: this.config.rateLimit.windowMs,
          max: this.config.rateLimit.maxPerWindow,
        })
      : undefined;

    // ---- gateways ----
    this.clientGateway = new ClientGateway({
      config: this.config,
      auth,
      registry,
      eventstore,
      permissions,
      hub: this.hub,
      storage: this.storage,
      secrets: secretsCrypto,
      rateLimiter: this.rateLimiter,
    });
    this.runnerGateway = new RunnerGateway({
      auth,
      hub: this.hub,
      registry,
      rateLimiter: this.rateLimiter,
      trustProxy: this.config.trustProxy,
      trustedProxyHops: this.config.trustedProxyHops,
    });

    // ---- HTTP(S) + upgrade routing ----
    // Serve native TLS when cert+key are configured; otherwise plaintext HTTP
    // (fine for loopback / behind a TLS-terminating proxy — the exposure gate in
    // start() refuses a routable plaintext bind unless explicitly allowed).
    const handler = (req: IncomingMessage, res: ServerResponse): void => {
      this.clientGateway.handleHttp(req, res);
    };
    this.http =
      this.config.tls !== undefined
        ? createHttpsServer(
            {
              cert: readTlsFile(this.config.tls.certFile, "RELAY_TLS_CERT_FILE"),
              key: readTlsFile(this.config.tls.keyFile, "RELAY_TLS_KEY_FILE"),
              // Refuse legacy protocol versions on an exposed relay.
              minVersion: "TLSv1.2",
            },
            handler,
          )
        : createHttpServer(handler);
    this.http.on("upgrade", (req, socket, head) => {
      this.handleUpgrade(req, socket as Duplex, head);
    });
  }

  /* ---- upgrade routing -------------------------------------------------- */

  /** Route a WS upgrade to the right gateway by path; destroy anything else. */
  private handleUpgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ): void {
    const url = new URL(
      req.url ?? "/",
      `http://${req.headers.host ?? "localhost"}`,
    );
    if (url.pathname === "/runner") {
      this.runnerGateway.handleUpgrade(req, socket, head);
    } else if (url.pathname === "/ws") {
      // Client upgrade auth is async (a client-token store lookup); on any
      // failure drop the socket rather than leak an unhandled rejection.
      void this.clientGateway.handleUpgrade(req, socket, head).catch(() => {
        socket.destroy();
      });
    } else {
      socket.destroy();
    }
  }

  /* ---- lifecycle -------------------------------------------------------- */

  /** Open storage, then bind + start listening. Resolves with the reachable URLs. */
  async start(): Promise<RelayAddress> {
    // EXPOSURE GATE: refuse to bind a routable host with an insecure config
    // (dev-default admin token / secrets key, or plaintext transport). No-op on a
    // loopback bind — local dev stays zero-config. Runs BEFORE any I/O.
    assertSafeToServe(this.config);

    // Open the durable store (idempotent schema creation; postgres connects).
    await this.storage.init();
    // Guarantee the DEFAULT team exists before serving traffic: the ADMIN token
    // acts as its owner and every legacy token/project resolves to it. init()
    // also provisions it, so this is belt-and-suspenders (and covers an injected
    // storage whose init is a no-op).
    await this.storage.ensureDefaultTeam();
    // Sweep for runs left ACTIVE by the previous process (often a run blocked on
    // a permission that outlived its runner). Each such runner gets a grace timer;
    // if it doesn't reconnect, its runs are terminated so a client never loops on
    // a dead prompt. A runner that reconnects promptly (same id) is spared.
    await this.hub.reconcileOrphanedRuns();
    return new Promise<RelayAddress>((resolvePromise, rejectPromise) => {
      const onError = (err: Error): void => rejectPromise(err);
      this.http.once("error", onError);
      this.http.listen(this.config.port, this.config.host, () => {
        this.http.off("error", onError);
        const { host, port } = this.config;
        // Reflect the real transport: HTTPS/WSS when native TLS is configured.
        const scheme = this.config.tls !== undefined ? "https" : "http";
        const url = `${scheme}://${host}:${port}`;
        const wsBase = url.replace(/^http/, "ws"); // http→ws, https→wss
        resolvePromise({
          url,
          wsUrl: `${wsBase}/ws`,
          runnerWsUrl: `${wsBase}/runner`,
        });
      });
    });
  }

  /** Tear everything down: gateways (live sockets), HTTP server, then storage. */
  async close(): Promise<void> {
    this.rateLimiter?.stop();
    this.hub.stopReconcilers();
    this.clientGateway.close();
    this.runnerGateway.close();
    await new Promise<void>((r, rej) =>
      this.http.close((err) => (err ? rej(err) : r())),
    );
    if (this.ownsStorage) await this.storage.close();
  }
}

/** Factory mirror of `new RelayServer(options)`. */
export function createRelayServer(options: RelayServerOptions): RelayServer {
  return new RelayServer(options);
}

/** Read a TLS PEM file, turning a missing/unreadable path into a clear error. */
function readTlsFile(path: string, envVar: string): Buffer {
  try {
    return readFileSync(path);
  } catch (err) {
    throw new Error(
      `Cannot read TLS material from ${envVar}=${path}: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

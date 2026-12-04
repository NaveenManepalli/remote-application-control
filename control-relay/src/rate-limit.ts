/**
 * rate-limit.ts — a tiny, dependency-free fixed-window rate limiter for the
 * relay's auth-sensitive surfaces (`/admin/*` token minting, the `/ws` and
 * `/runner` upgrade auth). It raises the cost of online token guessing and
 * admin-endpoint hammering (SEC-4) without any external store.
 *
 * Scope + honesty: this is a PER-INSTANCE, in-memory limiter — counters live in
 * this process only. In a multi-instance deployment behind a load balancer each
 * instance limits independently (an attacker spread across N instances gets N×
 * the budget). That is an acceptable first cut for the single-node and
 * sticky-session cases; a shared (Redis) limiter is the multi-instance upgrade.
 *
 * The window is fixed (not sliding): each key gets `max` hits per `windowMs`,
 * and the counter resets when the window rolls over. Memory is bounded by a
 * periodic sweep of expired buckets (the timer is `unref`'d so it never keeps
 * the process alive).
 */

import type { IncomingMessage } from "node:http";

/** Construction options for {@link RateLimiter}. */
export interface RateLimiterOptions {
  /** Window length in milliseconds. */
  windowMs: number;
  /** Max hits per key per window (inclusive). */
  max: number;
  /** Clock injection for deterministic tests. Defaults to `Date.now`. */
  now?: () => number;
  /**
   * Sweep interval for evicting expired buckets. Defaults to `windowMs`. Set a
   * value ≤ 0 to disable the background sweep (pruning still happens lazily on
   * access), which is what tests want to avoid a dangling timer.
   */
  sweepEveryMs?: number;
}

/** The outcome of a {@link RateLimiter.check}. */
export interface RateLimitResult {
  /** `true` when the hit is within budget; `false` when the limit is exceeded. */
  allowed: boolean;
  /** Ms until the current window resets (useful for a `Retry-After` header). */
  retryAfterMs: number;
  /** Remaining hits in the current window after this one (0 when blocked). */
  remaining: number;
}

interface Bucket {
  count: number;
  resetAt: number;
}

/**
 * A fixed-window, in-memory rate limiter keyed by an arbitrary string (typically
 * `"<scope>:<ip>"`). Not safe to share a single key's semantics across processes.
 */
export class RateLimiter {
  private readonly windowMs: number;
  private readonly max: number;
  private readonly now: () => number;
  private readonly buckets = new Map<string, Bucket>();
  private readonly sweepTimer?: ReturnType<typeof setInterval>;

  constructor(options: RateLimiterOptions) {
    this.windowMs = Math.max(1, Math.floor(options.windowMs));
    this.max = Math.max(1, Math.floor(options.max));
    this.now = options.now ?? Date.now;

    const sweepEvery = options.sweepEveryMs ?? this.windowMs;
    if (sweepEvery > 0) {
      this.sweepTimer = setInterval(() => this.prune(), sweepEvery);
      // Never let the sweep timer hold the event loop open.
      this.sweepTimer.unref?.();
    }
  }

  /**
   * Record one hit for `key` and report whether it is within budget. A blocked
   * hit still counts (so sustained abuse stays blocked until the window rolls),
   * which is the conservative choice for an auth surface.
   */
  check(key: string): RateLimitResult {
    const t = this.now();
    let bucket = this.buckets.get(key);
    if (bucket === undefined || t >= bucket.resetAt) {
      bucket = { count: 0, resetAt: t + this.windowMs };
      this.buckets.set(key, bucket);
    }
    bucket.count += 1;
    if (bucket.count > this.max) {
      return { allowed: false, retryAfterMs: bucket.resetAt - t, remaining: 0 };
    }
    return {
      allowed: true,
      retryAfterMs: bucket.resetAt - t,
      remaining: this.max - bucket.count,
    };
  }

  /** Evict buckets whose window has elapsed. Bounds memory over time. */
  prune(): void {
    const t = this.now();
    for (const [key, bucket] of this.buckets) {
      if (t >= bucket.resetAt) this.buckets.delete(key);
    }
  }

  /** Number of live buckets (for tests / introspection). */
  get size(): number {
    return this.buckets.size;
  }

  /** Stop the background sweep timer (call on server shutdown). */
  stop(): void {
    if (this.sweepTimer !== undefined) clearInterval(this.sweepTimer);
  }
}

/**
 * Best-effort client IP for rate-limit keying.
 *
 * `X-Forwarded-For` is honored ONLY when `trustProxy` is set, and even then the
 * LEFTMOST entries are NOT trusted — they are client-supplied and forgeable. An
 * appending proxy (nginx `proxy_add_x_forwarded_for`, most CDNs) writes the
 * address IT observed as the RIGHTMOST entry, so the real client is the
 * Nth-from-the-right hop, where N = `trustedProxyHops` (the number of proxies
 * that append to XFF). Taking the leftmost hop instead would let a caller send a
 * fresh forged `X-Forwarded-For` per request and land in a new bucket every time,
 * defeating the limiter entirely. Falls back to the socket address, then
 * `"unknown"`. When `trustProxy` is false the header is ignored outright.
 */
export function clientIp(
  req: IncomingMessage,
  trustProxy: boolean,
  trustedProxyHops = 1,
): string {
  if (trustProxy) {
    const xff = req.headers["x-forwarded-for"];
    const raw = Array.isArray(xff) ? xff.join(",") : xff;
    if (typeof raw === "string" && raw.trim().length > 0) {
      const hops = raw
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      // Index the hop the OUTERMOST trusted proxy appended (Nth from the right).
      const idx = hops.length - Math.max(1, trustedProxyHops);
      if (idx >= 0 && idx < hops.length) {
        const ip = hops[idx];
        if (ip !== undefined && ip.length > 0) return ip;
      }
      // Fewer entries than trusted hops ⇒ misconfig; fall through to the socket.
    }
  }
  return req.socket.remoteAddress ?? "unknown";
}

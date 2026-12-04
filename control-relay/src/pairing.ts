/**
 * pairing.ts — the SECOND FACTOR for "Sign in with Google" (a 2FA device-pairing code).
 *
 * A short, fast-expiring numeric code that is DISPLAYED ON THE MACHINE (the VS Code
 * extension polls `POST /admin/pairing-code` over loopback and shows it) and must be
 * entered ON THE PHONE after the Google account matches. It proves the person holding
 * the phone can physically see the machine's screen — so a matching Gmail alone (app +
 * account) cannot control the machine from anywhere. This is the "double check" the
 * owner asked for: Google identity + proof-of-presence at the machine.
 *
 * Single-user model: ONE active code per relay instance, kept in memory and NEVER
 * persisted (it is short-lived and low-value on its own). The code:
 *   • is generated with a CSPRNG (`randomInt`),
 *   • rotates automatically when it expires (TTL), and
 *   • is INVALIDATED after a successful pairing — so the machine's display shows a
 *     fresh code and each phone connect needs the code currently on screen.
 *
 * NOTE (multi-tenant): a single global code fits the single-user/one-machine model.
 * A multi-account relay would need the code keyed per account (Google `sub`); tracked
 * as future work. Even today the code only gates a sign-in whose identity is separately
 * proven by the Google ID token, so it never substitutes for that identity check.
 */

import { randomInt, timingSafeEqual } from "node:crypto";

/** A live pairing code and when it stops being valid. */
export interface PairingCode {
  /** 6-digit, zero-padded (e.g. "004271"). */
  code: string;
  /** Epoch ms after which the code is no longer accepted. */
  expiresAt: number;
}

/** Constant-time string compare (guards length first; `timingSafeEqual` needs equal length). */
function timingSafeEqualStr(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

/**
 * The relay's in-memory pairing-code state. Thread-affinity is trivial (Node is
 * single-threaded); no locking needed.
 */
/** Wrong guesses tolerated on one code before it is force-rotated (brute-force guard). */
const MAX_FAILS = 5;

export class PairingStore {
  readonly #ttlMs: number;
  #current: PairingCode | undefined;
  /** Consecutive wrong guesses against {@link #current}; rotates the code at {@link MAX_FAILS}. */
  #fails = 0;

  constructor(ttlMs: number) {
    this.#ttlMs = ttlMs;
  }

  /**
   * The current valid code, minting a fresh one when none exists or it has expired.
   * This is the DISPLAY source the machine polls — it does NOT rotate a still-valid
   * code (so the code on screen stays stable until it expires or is consumed).
   */
  getOrCreate(now: number = Date.now()): PairingCode {
    if (this.#current === undefined || this.#current.expiresAt <= now) {
      this.#current = { code: this.#generate(), expiresAt: now + this.#ttlMs };
      this.#fails = 0;
    }
    return this.#current;
  }

  /** Force a brand-new code (the "New code" action on the machine). */
  rotate(now: number = Date.now()): PairingCode {
    this.#current = { code: this.#generate(), expiresAt: now + this.#ttlMs };
    this.#fails = 0;
    return this.#current;
  }

  /**
   * Check a phone-supplied `candidate` against the current valid code. On success the
   * code is INVALIDATED (single-use) so the next display poll shows a fresh one and the
   * same code can't be replayed. Returns `true` only for the exact, unexpired code.
   *
   * Brute-force guard (M2): after {@link MAX_FAILS} wrong guesses the code is FORCE-ROTATED,
   * so an attacker holding the owner's Gmail can try at most a handful of guesses per code
   * (which itself expires in minutes) — making the 6-digit space effectively unguessable.
   */
  verifyAndConsume(candidate: string, now: number = Date.now()): boolean {
    const cur = this.#current;
    if (cur === undefined || cur.expiresAt <= now) return false;
    if (!timingSafeEqualStr(candidate, cur.code)) {
      if (++this.#fails >= MAX_FAILS) this.rotate(now); // moving target after too many misses
      return false;
    }
    this.#current = undefined; // consumed → a new code is minted on the next poll
    this.#fails = 0;
    return true;
  }

  /** 6 random digits, zero-padded. `randomInt` is CSPRNG-backed and unbiased. */
  #generate(): string {
    return String(randomInt(0, 1_000_000)).padStart(6, "0");
  }
}

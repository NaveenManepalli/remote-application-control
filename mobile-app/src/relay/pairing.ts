/**
 * pairing.ts — the QR pairing payload contract between the desktop VS Code
 * extension and this app.
 *
 * The extension's "Connect" panel encodes {@link encodePairing} into a QR; the
 * app's Connect screen scans it and {@link parsePairing} turns it back into a
 * `{ url, token }` pair that is used to connect with zero typing. Pure (no RN /
 * expo imports) so it is unit-testable.
 */

/** A scanned pairing: the relay base URL + the admin token to authenticate with. */
export interface Pairing {
  url: string;
  token: string;
}

/** Marker field so a generic QR isn't mistaken for a pairing code. */
const RAC_PAIRING_VERSION = 1;

/** Encode a pairing payload (the exact string the extension puts in its QR). */
export function encodePairing(url: string, token: string): string {
  return JSON.stringify({ rac: RAC_PAIRING_VERSION, url, token });
}

/**
 * Parse a scanned QR payload. Returns the `{ url, token }` for a valid Remote
 * App Control pairing code, or `null` for anything else (a plain URL, another
 * app's QR, malformed JSON, or missing/blank fields).
 */
export function parsePairing(data: string): Pairing | null {
  let obj: unknown;
  try {
    obj = JSON.parse(data);
  } catch {
    return null; // not JSON → not a pairing code
  }
  if (
    typeof obj === "object" &&
    obj !== null &&
    (obj as { rac?: unknown }).rac === RAC_PAIRING_VERSION &&
    typeof (obj as { url?: unknown }).url === "string" &&
    typeof (obj as { token?: unknown }).token === "string"
  ) {
    const { url, token } = obj as { url: string; token: string };
    if (url.trim().length > 0 && token.trim().length > 0) return { url, token };
  }
  return null;
}

/**
 * googleNative.native.ts — native "Sign in with Google" (P-B). Metro resolves this
 * on iOS/Android; the web build gets `googleNative.web.ts` instead, so the native
 * SDK never enters the web bundle.
 *
 * Returns a Google **ID token** for the WEB client audience, which the caller posts
 * to the relay's `POST /auth/google` to obtain the account's client token.
 */
import { GOOGLE_WEB_CLIENT_ID } from "./googleClientId";

let configured = false;

/** Pull the ID token out of the sign-in result across SDK shapes ({type,data} or flat). */
function extractIdToken(result: unknown): string | undefined {
  if (typeof result !== "object" || result === null) return undefined;
  const r = result as { type?: string; data?: { idToken?: unknown }; idToken?: unknown };
  if (r.type === "cancelled") return undefined;
  const token = r.data?.idToken ?? r.idToken;
  return typeof token === "string" && token.length > 0 ? token : undefined;
}

/** Run the native Google sign-in and return the ID token; throws on cancel/failure. */
export async function signInWithGoogleNative(): Promise<string> {
  // LAZY import (C1): loading @react-native-google-signin runs a TurboModule
  // getEnforcing at module top level, which THROWS in Expo Go (native module not
  // linked). Importing it here — only when the button is tapped — keeps the app
  // (and the admin-token/QR flow) working in Expo Go; it just errors on tap there.
  let GoogleSignin: typeof import("@react-native-google-signin/google-signin").GoogleSignin;
  try {
    ({ GoogleSignin } = await import("@react-native-google-signin/google-signin"));
  } catch {
    throw new Error("Google sign-in needs the installed app (a build with the native module), not Expo Go.");
  }
  if (!configured) {
    GoogleSignin.configure({ webClientId: GOOGLE_WEB_CLIENT_ID });
    configured = true;
  }
  await GoogleSignin.hasPlayServices({ showPlayServicesUpdateDialog: true });
  // Force the ACCOUNT CHOOSER every time: the SDK caches the last account and would
  // otherwise sign in silently. Clearing it makes signIn() show the picker, so a
  // multi-account phone can choose the account that matches the computer.
  try {
    await GoogleSignin.signOut();
  } catch {
    /* nothing cached yet — fine */
  }
  const result: unknown = await GoogleSignin.signIn();
  const idToken = extractIdToken(result);
  if (idToken === undefined) {
    throw new Error("Google sign-in was cancelled or returned no ID token.");
  }
  return idToken;
}

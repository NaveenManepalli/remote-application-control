/**
 * googleNative.web.ts — web stub. The native Google Sign-In SDK has no web build,
 * so Metro resolves THIS file for the web bundle (keeping `expo export --platform
 * web` clean). Google sign-in is an installed-app feature.
 */
export async function signInWithGoogleNative(): Promise<string> {
  throw new Error("Google sign-in is only available in the installed mobile app.");
}

/**
 * The Google "Web" OAuth client ID — the audience the native Google Sign-In SDK
 * requests the ID token for, and one of the relay's allowed audiences
 * (RELAY_GOOGLE_CLIENT_IDS). A client ID is PUBLIC (not a secret).
 */
export const GOOGLE_WEB_CLIENT_ID =
  process.env.EXPO_PUBLIC_GOOGLE_WEB_CLIENT_ID ??
  "YOUR_WEB_CLIENT_ID.apps.googleusercontent.com";

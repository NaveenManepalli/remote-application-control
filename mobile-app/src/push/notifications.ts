/**
 * push/notifications.ts — mobile PUSH NOTIFICATIONS (expo-notifications).
 *
 * The relay dispatches a push when a run needs approval or finishes (see
 * `control-relay/src/push.ts`). This module is the device half:
 *
 *   1. {@link initNotificationHandler} — how a push is shown while the app is
 *      foregrounded (call once at startup).
 *   2. {@link registerForPush} — ask permission, obtain this device's Expo push
 *      token, and register it with the relay (`POST /devices`). Returns the token
 *      so the caller can unregister on disconnect.
 *   3. {@link onNotificationTap} — deep-link: fire a handler with the push `data`
 *      (which carries `projectId`) when the user taps a notification — including
 *      the cold-start case (app opened FROM a notification).
 *
 * WHERE PUSH ACTUALLY WORKS — and why the import is LAZY:
 *
 *   • web (react-native-web)  → not supported (expo-notifications is native-only).
 *   • EXPO GO                 → remote push was **removed from Expo Go in SDK 53**.
 *     Merely IMPORTING expo-notifications there throws while the module loads
 *     ("Android Push notifications … was removed from Expo Go"), which crashes the
 *     app at startup — before any Platform guard inside a function could run. So we
 *     deliberately do NOT statically import it; it is `require`d lazily and only
 *     when push is actually supported (and even then inside a try/catch).
 *   • development build / standalone → fully supported; push works.
 *
 * Net effect: the app runs fine in Expo Go and on web (push simply no-ops), and
 * push lights up automatically once you run a development build.
 */

import { Platform } from "react-native";
import Constants from "expo-constants";
import type * as NotificationsModule from "expo-notifications";

import type { RelayClient } from "../relay/client";

/** `true` on a native (iOS/Android) target — the only place push can work at all. */
const NATIVE = Platform.OS !== "web";

/**
 * `true` when running inside **Expo Go**. `appOwnership` is `"expo"` in Expo Go and
 * null/absent in a development or standalone build — so this keeps push ENABLED in a
 * dev build (where it works) while disabling it in Expo Go (where importing the
 * module throws). Read defensively: the field is deprecated and may disappear, in
 * which case the lazy-require's try/catch below is the safety net.
 */
const IS_EXPO_GO =
  (Constants as { appOwnership?: string | null }).appOwnership === "expo";

/** Push is attempted only on a native target that is NOT Expo Go. */
const PUSH_SUPPORTED = NATIVE && !IS_EXPO_GO;

/**
 * Lazily resolve `expo-notifications`. NEVER a static import — see the header: in
 * Expo Go the module throws while loading and would take the whole app down. Returns
 * `null` whenever push isn't usable (web / Expo Go / load failure) so every caller
 * degrades to a silent no-op.
 */
let cached: typeof NotificationsModule | null | undefined;
function notifications(): typeof NotificationsModule | null {
  if (cached !== undefined) return cached;
  if (!PUSH_SUPPORTED) {
    if (IS_EXPO_GO) {
      console.warn(
        "[push] running in Expo Go — remote push was removed from Expo Go in SDK 53, " +
          "so push is disabled. Use a development build to enable it.",
      );
    }
    cached = null;
    return null;
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    cached = require("expo-notifications") as typeof NotificationsModule;
  } catch (err) {
    console.warn(
      `[push] expo-notifications could not be loaded — push disabled: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    cached = null;
  }
  return cached;
}

/** How a notification is presented while the app is in the foreground. */
export function initNotificationHandler(): void {
  const N = notifications();
  if (N === null) return;
  N.setNotificationHandler({
    handleNotification: async () => ({
      shouldShowBanner: true,
      shouldShowList: true,
      shouldPlaySound: true,
      shouldSetBadge: false,
    }),
  });
}

/** The EAS project id `getExpoPushTokenAsync` needs (from app config), or undefined. */
function easProjectId(): string | undefined {
  const fromExtra = (
    Constants.expoConfig?.extra as { eas?: { projectId?: unknown } } | undefined
  )?.eas?.projectId;
  const fromEas = (Constants.easConfig as { projectId?: unknown } | undefined)
    ?.projectId;
  const id = fromExtra ?? fromEas;
  return typeof id === "string" && id.length > 0 ? id : undefined;
}

/**
 * Request permission, fetch this device's Expo push token, and register it with the
 * relay. Returns the token on success, or `null` on web / Expo Go / denied permission
 * / any failure (push is best-effort — never block the app on it).
 */
export async function registerForPush(
  client: RelayClient,
): Promise<string | null> {
  const N = notifications();
  if (N === null) return null;
  try {
    const perm = await N.requestPermissionsAsync();
    if (!perm.granted && perm.status !== "granted") return null;

    const projectId = easProjectId();
    if (projectId === undefined) {
      // Without an EAS project id, Expo can't mint a push token — surface why.
      console.warn(
        "[push] no EAS projectId in app config (extra.eas.projectId) — " +
          "cannot obtain an Expo push token; push disabled on this device.",
      );
      return null;
    }

    const { data: token } = await N.getExpoPushTokenAsync({ projectId });
    await client.registerDevice(token, Platform.OS);
    return token;
  } catch (err) {
    console.warn(
      `[push] registration failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
}

/** Best-effort unregister (on disconnect / sign-out). Never throws. */
export async function unregisterPush(
  client: RelayClient,
  token: string,
): Promise<void> {
  if (notifications() === null) return;
  try {
    await client.unregisterDevice(token);
  } catch {
    /* best-effort */
  }
}

/** The push `data` payload from a tap response (carries projectId/runId/type). */
export type NotificationData = Record<string, unknown>;

function dataOf(
  response: NotificationsModule.NotificationResponse | null,
): NotificationData {
  const data = response?.notification?.request?.content?.data;
  return data !== null && typeof data === "object"
    ? (data as NotificationData)
    : {};
}

/**
 * Invoke `handler(data)` when the user taps a notification. Also fires for the
 * COLD-START case (the app was launched by tapping a notification). Returns an
 * unsubscribe function. No-op (returns a no-op unsubscribe) on web / in Expo Go.
 */
export function onNotificationTap(
  handler: (data: NotificationData) => void,
): () => void {
  const N = notifications();
  if (N === null) return () => {};

  // Cold start: the app was opened from a notification.
  void N.getLastNotificationResponseAsync().then((response) => {
    if (response !== null) handler(dataOf(response));
  });

  // Warm taps while the app is running.
  const sub = N.addNotificationResponseReceivedListener((response) => {
    handler(dataOf(response));
  });
  return () => sub.remove();
}

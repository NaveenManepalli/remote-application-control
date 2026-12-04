/**
 * App.tsx — the app root.
 *
 * Wires SafeAreaProvider + a dark NavigationContainer around the root stack.
 * On mount it hydrates the persisted connection and shows a splash until ready,
 * then starts at Projects when already connected, otherwise at Connect.
 */

import { StatusBar } from "expo-status-bar";
import { useEffect, type JSX } from "react";
import { ActivityIndicator, StyleSheet, View } from "react-native";
import { NavigationContainer } from "@react-navigation/native";
import { SafeAreaProvider } from "react-native-safe-area-context";
import {
  RootNavigator,
  navTheme,
  navigationRef,
  type RootStackParamList,
} from "./src/navigation";
import { useAppStore, useHydrated, useIsConnected } from "./src/state/store";
import { initNotificationHandler, onNotificationTap } from "./src/push/notifications";
import { theme } from "./src/theme";

export default function App(): JSX.Element {
  const hydrate = useAppStore((s) => s.hydrate);
  const hydrated = useHydrated();
  const connected = useIsConnected();

  useEffect(() => {
    void hydrate();
  }, [hydrate]);

  // Push: presentation behavior + deep-link on tap (open the tapped project's
  // thread). Both no-op on web; only active on a real device.
  useEffect(() => {
    initNotificationHandler();
    return onNotificationTap((data) => {
      const projectId = data.projectId;
      if (typeof projectId === "string" && navigationRef.isReady()) {
        navigationRef.navigate("Thread", { projectId });
      }
    });
  }, []);

  if (!hydrated) {
    return (
      <View style={styles.splash}>
        <ActivityIndicator color={theme.colors.accent} size="large" />
        <StatusBar style="light" />
      </View>
    );
  }

  const initialRouteName: keyof RootStackParamList = connected ? "Projects" : "Connect";

  return (
    <SafeAreaProvider>
      <StatusBar style="light" />
      <NavigationContainer ref={navigationRef} theme={navTheme}>
        <RootNavigator initialRouteName={initialRouteName} />
      </NavigationContainer>
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  splash: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: theme.colors.bg,
  },
});

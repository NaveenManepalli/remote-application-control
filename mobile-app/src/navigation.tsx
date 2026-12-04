/**
 * navigation.tsx — the root navigator + typed route contract.
 *
 * Four screens: the Connect gate, the chat-style Projects list, a project's
 * Thread, and that project's Dashboard (reached from INSIDE the Thread header,
 * not as a separate tab — one project = one thread + its own dashboard).
 */

import type { JSX } from "react";
import {
  createNavigationContainerRef,
  DarkTheme,
  type Theme as NavTheme,
} from "@react-navigation/native";
import {
  createNativeStackNavigator,
  type NativeStackNavigationOptions,
  type NativeStackScreenProps,
} from "@react-navigation/native-stack";
import ConnectScreen from "./screens/ConnectScreen";
import DashboardScreen from "./screens/DashboardScreen";
import ProjectListScreen from "./screens/ProjectListScreen";
import ProfileScreen from "./screens/ProfileScreen";
import ProjectThreadScreen from "./screens/ProjectThreadScreen";
import SecretsScreen from "./screens/SecretsScreen";
import TechnicalLogScreen from "./screens/TechnicalLogScreen";
import { theme } from "./theme";

/* -------------------------------------------------------------------------- */
/*  Route contract                                                            */
/* -------------------------------------------------------------------------- */

export type RootStackParamList = {
  Connect: undefined;
  Projects: undefined;
  Profile: undefined;
  Thread: { projectId: string; name?: string };
  Dashboard: { projectId: string; name?: string };
  Secrets: { projectId: string; name?: string };
  TechnicalLog: { projectId: string; name?: string };
};

/**
 * A container-level navigation ref so code OUTSIDE the React tree (e.g. a push
 * notification tap handler) can navigate. Passed to `NavigationContainer` in
 * App.tsx; guard calls with `navigationRef.isReady()`.
 */
export const navigationRef = createNavigationContainerRef<RootStackParamList>();

export type ConnectScreenProps = NativeStackScreenProps<RootStackParamList, "Connect">;
export type ProjectListScreenProps = NativeStackScreenProps<RootStackParamList, "Projects">;
export type ProfileScreenProps = NativeStackScreenProps<RootStackParamList, "Profile">;
export type ThreadScreenProps = NativeStackScreenProps<RootStackParamList, "Thread">;
export type DashboardScreenProps = NativeStackScreenProps<RootStackParamList, "Dashboard">;
export type SecretsScreenProps = NativeStackScreenProps<RootStackParamList, "Secrets">;
export type TechnicalLogScreenProps = NativeStackScreenProps<RootStackParamList, "TechnicalLog">;

/* -------------------------------------------------------------------------- */
/*  Navigation theme (dark, accent-tinted)                                    */
/* -------------------------------------------------------------------------- */

/** The dark theme handed to `NavigationContainer`. */
export const navTheme: NavTheme = {
  ...DarkTheme,
  dark: true,
  colors: {
    ...DarkTheme.colors,
    primary: theme.colors.accent,
    background: theme.colors.bg,
    card: theme.colors.surface,
    text: theme.colors.text,
    border: theme.colors.border,
    notification: theme.colors.accent,
  },
};

const screenOptions: NativeStackNavigationOptions = {
  headerStyle: { backgroundColor: theme.colors.surface },
  headerTintColor: theme.colors.accent,
  headerTitleStyle: { color: theme.colors.text, fontWeight: theme.font.weights.semibold },
  headerShadowVisible: false,
  contentStyle: { backgroundColor: theme.colors.bg },
};

/* -------------------------------------------------------------------------- */
/*  Root navigator                                                            */
/* -------------------------------------------------------------------------- */

const Stack = createNativeStackNavigator<RootStackParamList>();

export interface RootNavigatorProps {
  initialRouteName: keyof RootStackParamList;
}

export function RootNavigator({ initialRouteName }: RootNavigatorProps): JSX.Element {
  return (
    <Stack.Navigator initialRouteName={initialRouteName} screenOptions={screenOptions}>
      <Stack.Screen name="Connect" component={ConnectScreen} options={{ title: "Connect" }} />
      <Stack.Screen name="Projects" component={ProjectListScreen} options={{ title: "Projects" }} />
      <Stack.Screen name="Profile" component={ProfileScreen} options={{ title: "Account" }} />
      <Stack.Screen
        name="Thread"
        component={ProjectThreadScreen}
        options={({ route }) => ({ title: route.params.name ?? "Project" })}
      />
      <Stack.Screen
        name="Dashboard"
        component={DashboardScreen}
        options={({ route }) => ({
          title: route.params.name ? `${route.params.name} · Dashboard` : "Dashboard",
        })}
      />
      <Stack.Screen
        name="Secrets"
        component={SecretsScreen}
        options={({ route }) => ({
          title: route.params.name ? `${route.params.name} · Secrets` : "Secrets",
        })}
      />
      <Stack.Screen
        name="TechnicalLog"
        component={TechnicalLogScreen}
        options={({ route }) => ({
          title: route.params.name ? `${route.params.name} · Log` : "Technical Log",
        })}
      />
    </Stack.Navigator>
  );
}

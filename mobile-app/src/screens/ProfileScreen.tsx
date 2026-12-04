/**
 * ProfileScreen — the account/profile view: who you're signed in as, which machine
 * you're connected to, and Log out. Reached from the Projects header.
 */

import { useState, type JSX } from "react";
import { StyleSheet, Text, View } from "react-native";
import {
  AppButton,
  Avatar,
  Caption,
  Card,
  Row,
  Screen,
} from "../components/ui";
import type { ProfileScreenProps } from "../navigation";
import { useAppStore, useConn } from "../state/store";
import { theme } from "../theme";

const { colors, font } = theme;

/** Friendly host for "connected to" (the relay the phone talks to). */
function relayHost(baseUrl: string): string {
  try {
    return new URL(baseUrl).host;
  } catch {
    return baseUrl;
  }
}

export default function ProfileScreen({ navigation }: ProfileScreenProps): JSX.Element {
  const conn = useConn();
  const disconnect = useAppStore((s) => s.disconnect);
  const [busy, setBusy] = useState(false);

  const identity = conn.email ?? "Connected with a token";
  const via = conn.email ? "Signed in with Google" : "Manual connection";

  const onLogout = async (): Promise<void> => {
    setBusy(true);
    try {
      await disconnect();
      navigation.replace("Connect");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Screen>
      <View style={styles.content}>
        <View style={styles.header}>
          <Avatar name={conn.email ?? "You"} />
          <Text style={styles.identity} numberOfLines={1}>
            {identity}
          </Text>
          <Caption tone="dim">{via}</Caption>
        </View>

        <Card style={styles.card}>
          <Row justify="space-between" gap={theme.space(2)}>
            <Caption tone="dim">Account</Caption>
            <Text style={styles.value} numberOfLines={1}>
              {conn.email ?? "—"}
            </Text>
          </Row>
          <View style={styles.divider} />
          <Row justify="space-between" gap={theme.space(2)}>
            <Caption tone="dim">Connected to</Caption>
            <Text style={styles.value} numberOfLines={1}>
              {relayHost(conn.baseUrl)}
            </Text>
          </Row>
          <View style={styles.divider} />
          <Row justify="space-between" gap={theme.space(2)}>
            <Caption tone="dim">Status</Caption>
            <Row gap={theme.space(2)}>
              <View
                style={[
                  styles.dot,
                  { backgroundColor: conn.status === "connected" ? colors.success : colors.textFaint },
                ]}
              />
              <Text style={styles.value}>{conn.status === "connected" ? "Connected" : conn.status}</Text>
            </Row>
          </Row>
        </Card>

        <Caption tone="faint" style={styles.hint}>
          This is the machine your projects run on. Sign in on your computer (VS Code) with the
          same Google account to link a machine.
        </Caption>

        <AppButton title="Log out" variant="danger" onPress={onLogout} loading={busy} />
      </View>
    </Screen>
  );
}

const styles = StyleSheet.create({
  content: {
    flex: 1,
    padding: theme.space(5),
    gap: theme.space(5),
  },
  header: {
    alignItems: "center",
    gap: theme.space(2),
    marginTop: theme.space(4),
  },
  identity: {
    color: colors.text,
    fontSize: font.sizes.lg,
    fontWeight: font.weights.bold,
    textAlign: "center",
  },
  card: {
    gap: theme.space(3),
  },
  value: {
    color: colors.text,
    fontSize: font.sizes.md,
    fontWeight: font.weights.medium,
    flexShrink: 1,
  },
  divider: {
    height: StyleSheet.hairlineWidth,
    backgroundColor: colors.border,
  },
  dot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    alignSelf: "center",
  },
  hint: {
    textAlign: "center",
  },
});

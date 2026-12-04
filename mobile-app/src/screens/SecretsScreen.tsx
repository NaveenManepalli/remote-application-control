/**
 * SecretsScreen — per-project secrets vault (the relay's `/projects/:id/secrets`).
 *
 * Lists a project's stored secret NAMES (values are write-only — the relay never
 * returns them), lets an admin add a `name`+`value` (encrypted at rest server-side
 * and injected into runs), and delete one. Reached from the Thread header's 🔑.
 *
 * Talks to the relay through a short-lived {@link RelayClient} borrowed from the
 * persisted connection (mirrors ProjectListScreen's create-project call).
 */

import { useCallback, useEffect, useState, type JSX } from "react";
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import {
  AppButton,
  AppTextInput,
  Caption,
  Card,
  EmptyState,
  KeyboardAvoider,
  Row,
  Screen,
} from "../components/ui";
import type { SecretsScreenProps } from "../navigation";
import { RelayClient, RelayError, type SecretMeta } from "../relay/client";
import { useConn } from "../state/store";
import { theme } from "../theme";

function errorMessage(err: unknown): string {
  if (err instanceof RelayError) return err.message;
  if (err instanceof Error && err.message) return err.message;
  return "Something went wrong.";
}

export default function SecretsScreen({ route }: SecretsScreenProps): JSX.Element {
  const { projectId } = route.params;
  const conn = useConn();

  const client =
    conn.baseUrl && conn.token
      ? new RelayClient({ baseUrl: conn.baseUrl, token: conn.token })
      : null;

  const [secrets, setSecrets] = useState<SecretMeta[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const [adding, setAdding] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);

  const load = useCallback(async (): Promise<void> => {
    if (!client) {
      setError("Not connected to a relay.");
      setLoading(false);
      return;
    }
    setError(null);
    try {
      setSecrets(await client.listSecrets(projectId));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, conn.baseUrl, conn.token]);

  useEffect(() => {
    void load();
  }, [load]);

  const onAdd = useCallback(async (): Promise<void> => {
    const n = name.trim();
    if (!n) {
      setFormError("A name is required.");
      return;
    }
    if (!value) {
      setFormError("A value is required.");
      return;
    }
    if (!client) {
      setFormError("Not connected to a relay.");
      return;
    }
    setAdding(true);
    setFormError(null);
    try {
      await client.createSecret(projectId, n, value);
      setName("");
      setValue("");
      await load();
    } catch (err) {
      setFormError(errorMessage(err));
    } finally {
      setAdding(false);
    }
  }, [name, value, projectId, client, load]);

  const onDelete = useCallback(
    async (secretName: string): Promise<void> => {
      if (!client) return;
      setDeleting(secretName);
      setError(null);
      try {
        await client.deleteSecret(projectId, secretName);
        await load();
      } catch (err) {
        setError(errorMessage(err));
      } finally {
        setDeleting(null);
      }
    },
    [projectId, client, load],
  );

  const renderItem = useCallback(
    ({ item }: { item: SecretMeta }): JSX.Element => (
      <Card style={styles.row} padded>
        <Row justify="space-between" gap={theme.space(2)}>
          <View style={styles.flex}>
            <Text style={styles.name} numberOfLines={1}>
              🔑 {item.name}
            </Text>
            <Caption tone="faint">value hidden · added {item.createdAt.slice(0, 10)}</Caption>
          </View>
          <AppButton
            title="Delete"
            variant="danger"
            onPress={() => onDelete(item.name)}
            loading={deleting === item.name}
            style={styles.deleteBtn}
          />
        </Row>
      </Card>
    ),
    [onDelete, deleting],
  );

  return (
    <Screen edges={["bottom", "left", "right"]}>
      <KeyboardAvoider>
        <FlatList
          data={secrets}
          keyExtractor={(s) => s.name}
          renderItem={renderItem}
          contentContainerStyle={styles.list}
          ListHeaderComponent={
            <Caption tone="dim" style={styles.intro}>
              Secrets are encrypted at rest and injected into this project's runs. Values are
              write-only — the relay never returns them.
            </Caption>
          }
          ListEmptyComponent={
            loading ? (
              <View style={styles.centered}>
                <ActivityIndicator color={theme.colors.accent} />
              </View>
            ) : (
              <EmptyState glyph="🔑" title="No secrets yet" subtitle="Add an API key or token below." />
            )
          }
        />

        {error ? (
          <Pressable onPress={load} style={styles.errorBar}>
            <Text style={styles.errorText}>{`${error}  ·  tap to retry`}</Text>
          </Pressable>
        ) : null}

        <ScrollView
          style={styles.form}
          contentContainerStyle={styles.formInner}
          keyboardShouldPersistTaps="handled"
        >
          <AppTextInput
            label="Name"
            value={name}
            onChangeText={setName}
            placeholder="OPENAI_API_KEY"
            autoCapitalize="characters"
            autoCorrect={false}
          />
          <AppTextInput
            label="Value"
            value={value}
            onChangeText={setValue}
            placeholder="sk-…"
            autoCapitalize="none"
            autoCorrect={false}
            secureTextEntry
          />
          {formError ? (
            <Caption tone="default" style={styles.formError}>
              {formError}
            </Caption>
          ) : null}
          <AppButton title="Add secret" onPress={onAdd} loading={adding} />
        </ScrollView>
      </KeyboardAvoider>
    </Screen>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  list: { padding: theme.space(3), gap: theme.space(2), flexGrow: 1 },
  intro: { marginBottom: theme.space(2) },
  row: {},
  name: {
    color: theme.colors.text,
    fontSize: theme.font.sizes.md,
    fontWeight: theme.font.weights.semibold,
  },
  deleteBtn: { minHeight: 40, paddingHorizontal: theme.space(3) },
  centered: { padding: theme.space(6), alignItems: "center" },
  form: {
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: theme.colors.border,
    backgroundColor: theme.colors.surface,
    maxHeight: 320,
  },
  formInner: { padding: theme.space(3), gap: theme.space(3) },
  formError: { color: theme.colors.danger },
  errorBar: {
    backgroundColor: theme.colors.surfaceAlt,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: theme.colors.danger,
    paddingHorizontal: theme.space(4),
    paddingVertical: theme.space(2.5),
  },
  errorText: { color: theme.colors.danger, fontSize: theme.font.sizes.sm },
});

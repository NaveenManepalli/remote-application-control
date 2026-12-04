/**
 * ProjectListScreen — the HOME screen: a chat-style project list.
 *
 * Renders the store's projects as WhatsApp-style rows (avatar · name · latest
 * activity · status dot + presence + relative time + unread badge). Supports
 * pull-to-refresh, a "+" affordance that scaffolds a new project through the
 * relay, an empty state that guides the user to connect a runner, and a header
 * disconnect action. Tapping a row opens that project's Thread.
 *
 * Talks to the relay ONLY through the shared store actions + a short-lived
 * {@link RelayClient} for the one-shot create call (the store keeps its own
 * client private, so creation borrows the persisted `{ baseUrl, token }`).
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useState,
  type JSX,
} from "react";
import {
  ActivityIndicator,
  FlatList,
  Modal,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import {
  AppButton,
  AppTextInput,
  Avatar,
  Badge,
  Caption,
  Card,
  EmptyState,
  KeyboardAvoider,
  Row,
  Screen,
  StatusDot,
} from "../components/ui";
import type { ProjectListScreenProps } from "../navigation";
import { RelayClient, RelayError } from "../relay/client";
import type { ProjectSummary } from "../relay/protocol";
import type { ProjectView } from "../state/reducer";
import { useAppStore, useConn, useProjects } from "../state/store";
import { statusLabel, theme } from "../theme";

/* -------------------------------------------------------------------------- */
/*  Helpers                                                                    */
/* -------------------------------------------------------------------------- */

/** Best-effort human message from an unknown thrown value. */
function errorMessage(err: unknown): string {
  if (err instanceof RelayError) return err.message;
  if (err instanceof Error && err.message) return err.message;
  return "Something went wrong. Pull to retry.";
}

/**
 * A friendly, actionable message for a failed create-project. The relay's
 * error `code` distinguishes the create-specific conditions (see the hub's
 * `createProject` / the gateway's `POST /projects`) so we can tell the user
 * exactly what to do rather than surfacing a raw status.
 */
function createErrorMessage(err: unknown): string {
  if (err instanceof RelayError) {
    switch (err.code) {
      case "no_runner":
        return (
          "No connected runner is available for this workspace. Start the runner " +
          "bridge on the machine where the project should live, then try again."
        );
      case "create_timeout":
        return "The runner didn't finish creating the project in time. Check the runner and try again.";
      case "create_rejected":
        // The runner's own reason (e.g. a scaffold failure) is in the message.
        return err.message || "The runner could not create the project.";
      case "forbidden":
        return "You need an admin role in this team to create projects.";
    }
  }
  return errorMessage(err);
}

/** Compact relative time ("now", "5m", "3h", "2d") from an ISO timestamp. */
function relativeTime(iso?: string): string {
  if (!iso) return "";
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return "";
  const diff = Date.now() - then;
  if (diff < 45_000) return "now";
  const mins = Math.round(diff / 60_000);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs}h`;
  const days = Math.round(hrs / 24);
  if (days < 7) return `${days}d`;
  const weeks = Math.round(days / 7);
  if (weeks < 5) return `${weeks}w`;
  const months = Math.round(days / 30);
  if (months < 12) return `${months}mo`;
  return `${Math.round(days / 365)}y`;
}

/** The latest-activity subtitle for a row (live view wins over the summary). */
function subtitleFor(project: ProjectSummary, view: ProjectView | undefined): string {
  const status = view?.status ?? project.status;
  if (status === "needs-approval") return statusLabel("needs-approval");
  if (status === "running") return statusLabel("running");
  if (view?.lastResult) {
    const result = view.lastResult;
    if (result.isError) return "Last run ended with an error";
    const summary = result.result?.trim().split("\n")[0];
    if (summary) return summary;
    return `Completed · ${result.numTurns} turn${result.numTurns === 1 ? "" : "s"}`;
  }
  return project.path;
}

/** The most recent activity timestamp we can attribute to a project. */
function timestampFor(project: ProjectSummary, view: ProjectView | undefined): string | undefined {
  return view?.stats.lastActivity ?? project.createdAt;
}

/* -------------------------------------------------------------------------- */
/*  Screen                                                                     */
/* -------------------------------------------------------------------------- */

export default function ProjectListScreen({ navigation }: ProjectListScreenProps): JSX.Element {
  const projects = useProjects();
  const views = useAppStore((s) => s.views);
  const refreshProjects = useAppStore((s) => s.refreshProjects);
  const renameProject = useAppStore((s) => s.renameProject);
  const conn = useConn();

  const [loading, setLoading] = useState(projects.length === 0);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Per-project acknowledged event count → drives the unread badge. Kept local:
  // the foundation has no durable read-state, so unread is the number of live
  // events seen for a project since it was last viewed.
  const [seen, setSeen] = useState<Record<string, number>>({});

  // Rename modal state (opened via a long-press on a row).
  const [renameTarget, setRenameTarget] = useState<ProjectSummary | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [renaming, setRenaming] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);

  // New-project modal state.
  const [modalVisible, setModalVisible] = useState(false);
  /** "create" scaffolds a NEW project; "existing" adopts a folder already on disk. */
  const [mode, setMode] = useState<"create" | "existing">("create");
  const [draftName, setDraftName] = useState("");
  const [draftIdea, setDraftIdea] = useState("");
  /** Target folder: where to scaffold (create) or the folder to adopt (existing). */
  const [draftPath, setDraftPath] = useState("");
  const [creating, setCreating] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  /* --- data loading --------------------------------------------------- */

  const load = useCallback(async (): Promise<void> => {
    setError(null);
    try {
      await refreshProjects();
    } catch (err) {
      setError(errorMessage(err));
    }
  }, [refreshProjects]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      await load();
      if (!cancelled) setLoading(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [load]);

  const onRefresh = useCallback(async (): Promise<void> => {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  }, [load]);

  // On returning to the list, acknowledge everything currently known so a thread
  // the user just read does not linger as "unread".
  useEffect(() => {
    const unsubscribe = navigation.addListener("focus", () => {
      const current = useAppStore.getState().views;
      setSeen((prev) => {
        const next = { ...prev };
        for (const [id, view] of Object.entries(current)) next[id] = view.stats.events;
        return next;
      });
    });
    return unsubscribe;
  }, [navigation]);

  /* --- actions -------------------------------------------------------- */

  const openModal = useCallback((): void => {
    setFormError(null);
    setMode("create");
    setDraftName("");
    setDraftIdea("");
    setDraftPath("");
    setModalVisible(true);
  }, []);

  const closeModal = useCallback((): void => {
    setModalVisible(false);
  }, []);

  const openRename = useCallback((project: ProjectSummary): void => {
    setRenameTarget(project);
    setRenameDraft(project.name);
    setRenameError(null);
  }, []);

  const closeRename = useCallback((): void => {
    setRenameTarget(null);
  }, []);

  const handleRename = useCallback(async (): Promise<void> => {
    if (!renameTarget) return;
    const name = renameDraft.trim();
    // No change → just close. (A BLANK name is allowed: the relay reverts the
    // project to its original runner-announced name.)
    if (name === renameTarget.name) {
      setRenameTarget(null);
      return;
    }
    setRenaming(true);
    setRenameError(null);
    try {
      await renameProject(renameTarget.id, name);
      setRenameTarget(null);
    } catch (err) {
      setRenameError(errorMessage(err));
    } finally {
      setRenaming(false);
    }
  }, [renameTarget, renameDraft, renameProject]);

  const openProfile = useCallback((): void => {
    navigation.navigate("Profile");
  }, [navigation]);

  const openThread = useCallback(
    (project: ProjectSummary): void => {
      const count = useAppStore.getState().views[project.id]?.stats.events ?? 0;
      setSeen((prev) => ({ ...prev, [project.id]: count }));
      navigation.navigate("Thread", { projectId: project.id, name: project.name });
    },
    [navigation],
  );

  const handleCreate = useCallback(async (): Promise<void> => {
    const name = draftName.trim();
    const path = draftPath.trim();
    if (!name) {
      setFormError("A project name is required.");
      return;
    }
    // Adopting an existing folder needs its path; scaffolding a new one doesn't
    // (a blank folder means "the runner's default location").
    if (mode === "existing" && !path) {
      setFormError("A folder path is required to add an existing project.");
      return;
    }
    if (!conn.token || !conn.baseUrl) {
      setFormError("Not connected to a relay.");
      return;
    }
    setCreating(true);
    setFormError(null);
    try {
      const client = new RelayClient({ baseUrl: conn.baseUrl, token: conn.token });
      // "existing" -> register the dir as-is ({name, path}); "create" -> scaffold a
      // new project, optionally INTO `dir` ({name, idea?, dir?}). The relay picks
      // register vs scaffold by the presence of `path`.
      const input =
        mode === "existing"
          ? { name, path }
          : {
              name,
              ...(draftIdea.trim() ? { idea: draftIdea.trim() } : {}),
              ...(path ? { dir: path } : {}),
            };
      await client.createOrRegisterProject(input);
      setModalVisible(false);
      setDraftName("");
      setDraftIdea("");
      setDraftPath("");
      await load();
    } catch (err) {
      setFormError(createErrorMessage(err));
    } finally {
      setCreating(false);
    }
  }, [mode, draftName, draftIdea, draftPath, conn.token, conn.baseUrl, load]);

  /* --- header actions ------------------------------------------------- */

  useLayoutEffect(() => {
    navigation.setOptions({
      headerLeft: () => (
        <Pressable
          onPress={openProfile}
          hitSlop={8}
          style={styles.headerAction}
          accessibilityRole="button"
          accessibilityLabel="Account"
        >
          <Text style={styles.headerActionText}>Account</Text>
        </Pressable>
      ),
      headerRight: () => (
        <Pressable
          onPress={openModal}
          hitSlop={8}
          style={styles.headerAction}
          accessibilityRole="button"
          accessibilityLabel="New project"
        >
          <Text style={styles.headerPlus}>＋</Text>
        </Pressable>
      ),
    });
  }, [navigation, openProfile, openModal]);

  /* --- rows ----------------------------------------------------------- */

  const renderItem = useCallback(
    ({ item }: { item: ProjectSummary }): JSX.Element => {
      const view = views[item.id];
      const eventCount = view?.stats.events ?? 0;
      const acknowledged = seen[item.id] ?? eventCount;
      const unread = Math.max(0, eventCount - acknowledged);
      const time = relativeTime(timestampFor(item, view));

      return (
        <Card
          onPress={() => openThread(item)}
          onLongPress={() => openRename(item)}
          style={styles.row}
          padded={false}
        >
          <View style={styles.rowInner}>
            <Avatar name={item.name} />
            <View style={styles.meta}>
              <Row justify="space-between" gap={theme.space(2)}>
                <Text style={styles.name} numberOfLines={1}>
                  {item.name}
                </Text>
                {time ? (
                  <Caption tone="faint" style={styles.time}>
                    {time}
                  </Caption>
                ) : null}
              </Row>
              <Row justify="space-between" gap={theme.space(2)} align="flex-end">
                <Caption
                  tone={view?.status === "needs-approval" ? "default" : "dim"}
                  numberOfLines={1}
                  style={styles.subtitle}
                >
                  {subtitleFor(item, view)}
                </Caption>
                <View style={styles.rightCol}>
                  <StatusDot state={view?.status ?? item.status} online={item.online} />
                  <Badge count={unread} />
                </View>
              </Row>
              <Text
                style={[
                  styles.presence,
                  { color: item.online ? theme.colors.online : theme.colors.textFaint },
                ]}
              >
                {item.online ? "● online" : "○ offline"}
              </Text>
            </View>
          </View>
        </Card>
      );
    },
    [views, seen, openThread, openRename],
  );

  /* --- render --------------------------------------------------------- */

  return (
    <Screen edges={["bottom", "left", "right"]}>
      {error ? (
        <Pressable onPress={onRefresh} style={styles.errorBanner}>
          <Caption tone="default" style={styles.errorText}>
            {error}
          </Caption>
          <Caption tone="faint">Tap to retry</Caption>
        </Pressable>
      ) : null}

      <FlatList
        data={projects}
        keyExtractor={(p) => p.id}
        renderItem={renderItem}
        contentContainerStyle={styles.list}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={onRefresh}
            tintColor={theme.colors.accent}
            colors={[theme.colors.accent]}
          />
        }
        ListEmptyComponent={
          loading ? (
            <View style={styles.centered}>
              <ActivityIndicator color={theme.colors.accent} size="large" />
              <Caption tone="faint" style={styles.loadingText}>
                Loading projects…
              </Caption>
            </View>
          ) : (
            <EmptyState
              glyph="💬"
              title="No projects yet"
              subtitle="Connect a runner on your machine and its projects appear here — or scaffold a new one now."
              action={<AppButton title="New project" leftGlyph="＋" onPress={openModal} />}
            />
          )
        }
      />

      <Modal
        visible={modalVisible}
        animationType="slide"
        onRequestClose={closeModal}
        transparent={false}
      >
        <Screen>
          <KeyboardAvoider>
            <ScrollView
              contentContainerStyle={styles.modalContent}
              keyboardShouldPersistTaps="handled"
            >
              <Text style={styles.modalTitle}>New project</Text>
              <Caption style={styles.modalSubtitle}>
                {mode === "create"
                  ? "Scaffold a brand-new project — optionally on a specific disk/folder."
                  : "Add a project folder you already have on your machine, and control it from here."}
              </Caption>

              <View style={styles.modalForm}>
                {/* Create-new vs Add-existing */}
                <Row gap={theme.space(2)} style={styles.segment}>
                  {(
                    [
                      { value: "create", label: "Create new" },
                      { value: "existing", label: "Add existing" },
                    ] as const
                  ).map((seg) => {
                    const active = mode === seg.value;
                    return (
                      <Pressable
                        key={seg.value}
                        accessibilityRole="button"
                        accessibilityState={{ selected: active }}
                        accessibilityLabel={seg.label}
                        onPress={() => {
                          setMode(seg.value);
                          setFormError(null);
                        }}
                        style={[styles.segmentBtn, active && styles.segmentBtnActive]}
                      >
                        <Text
                          style={[
                            styles.segmentText,
                            active && styles.segmentTextActive,
                          ]}
                        >
                          {seg.label}
                        </Text>
                      </Pressable>
                    );
                  })}
                </Row>

                <AppTextInput
                  label="Name"
                  value={draftName}
                  onChangeText={setDraftName}
                  placeholder="my-app"
                  autoCapitalize="none"
                  autoCorrect={false}
                  autoFocus
                />

                {mode === "create" ? (
                  <>
                    <AppTextInput
                      label="Idea (optional)"
                      value={draftIdea}
                      onChangeText={setDraftIdea}
                      placeholder="A to-do app with reminders"
                      multiline
                    />
                    <View>
                      <AppTextInput
                        label="Folder (optional)"
                        value={draftPath}
                        onChangeText={setDraftPath}
                        placeholder="e.g. D:\projects\my-app"
                        autoCapitalize="none"
                        autoCorrect={false}
                      />
                      <Caption tone="dim" style={styles.fieldHint}>
                        Absolute path on your computer to scaffold into. Leave blank for
                        the runner's default location.
                      </Caption>
                    </View>
                  </>
                ) : (
                  <View>
                    <AppTextInput
                      label="Folder path"
                      value={draftPath}
                      onChangeText={setDraftPath}
                      placeholder="e.g. E:\work\existing-repo"
                      autoCapitalize="none"
                      autoCorrect={false}
                    />
                    <Caption tone="dim" style={styles.fieldHint}>
                      Absolute path to a folder that already exists on your computer.
                      It's adopted as-is — nothing is overwritten.
                    </Caption>
                  </View>
                )}
                {formError ? (
                  <Caption tone="default" style={styles.formError}>
                    {formError}
                  </Caption>
                ) : null}
                <Row gap={theme.space(2)} style={styles.modalActions}>
                  <AppButton
                    title="Cancel"
                    variant="ghost"
                    onPress={closeModal}
                    style={styles.modalBtn}
                  />
                  <AppButton
                    title={mode === "existing" ? "Add" : "Create"}
                    onPress={handleCreate}
                    loading={creating}
                    style={styles.modalBtn}
                  />
                </Row>
              </View>
            </ScrollView>
          </KeyboardAvoider>
        </Screen>
      </Modal>

      <Modal
        visible={renameTarget !== null}
        animationType="slide"
        onRequestClose={closeRename}
        transparent={false}
      >
        <Screen>
          <KeyboardAvoider>
            <ScrollView
              contentContainerStyle={styles.modalContent}
              keyboardShouldPersistTaps="handled"
            >
              <Text style={styles.modalTitle}>Rename chat</Text>
              <Caption style={styles.modalSubtitle}>
                Give this project a name that makes sense to you — the folder on disk
                is untouched. Leave the name blank to restore its original name.
              </Caption>
              <View style={styles.modalForm}>
                <AppTextInput
                  label="Name"
                  value={renameDraft}
                  onChangeText={setRenameDraft}
                  placeholder="my-app"
                  autoCapitalize="none"
                  autoCorrect={false}
                  autoFocus
                  maxLength={200}
                  onSubmitEditing={handleRename}
                  returnKeyType="done"
                />
                {renameError ? (
                  <Caption tone="default" style={styles.formError}>
                    {renameError}
                  </Caption>
                ) : null}
                <Row gap={theme.space(2)} style={styles.modalActions}>
                  <AppButton
                    title="Cancel"
                    variant="ghost"
                    onPress={closeRename}
                    style={styles.modalBtn}
                  />
                  <AppButton
                    title="Save"
                    onPress={handleRename}
                    loading={renaming}
                    style={styles.modalBtn}
                  />
                </Row>
              </View>
            </ScrollView>
          </KeyboardAvoider>
        </Screen>
      </Modal>
    </Screen>
  );
}

/* -------------------------------------------------------------------------- */
/*  Styles                                                                     */
/* -------------------------------------------------------------------------- */

const styles = StyleSheet.create({
  list: {
    padding: theme.space(3),
    gap: theme.space(2),
    flexGrow: 1,
  },
  row: {
    padding: theme.space(3),
  },
  rowInner: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.space(3),
  },
  meta: {
    flex: 1,
    gap: theme.space(1),
  },
  name: {
    flexShrink: 1,
    color: theme.colors.text,
    fontSize: theme.font.sizes.md,
    fontWeight: theme.font.weights.semibold,
  },
  time: {
    fontSize: theme.font.sizes.xs,
  },
  subtitle: {
    flex: 1,
  },
  rightCol: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.space(2),
  },
  presence: {
    fontSize: theme.font.sizes.xs,
    fontWeight: theme.font.weights.medium,
  },
  centered: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: theme.space(6),
    gap: theme.space(3),
  },
  loadingText: {
    textAlign: "center",
  },
  errorBanner: {
    margin: theme.space(3),
    marginBottom: 0,
    padding: theme.space(3),
    borderRadius: theme.radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: theme.colors.danger,
    backgroundColor: theme.colors.surfaceAlt,
    gap: theme.space(1),
  },
  errorText: {
    color: theme.colors.danger,
  },
  modalContent: {
    padding: theme.space(5),
    gap: theme.space(2),
    flexGrow: 1,
    justifyContent: "center",
  },
  modalTitle: {
    color: theme.colors.text,
    fontSize: theme.font.sizes.xxl,
    fontWeight: theme.font.weights.bold,
  },
  modalSubtitle: {
    marginBottom: theme.space(4),
  },
  modalForm: {
    gap: theme.space(4),
  },
  modalActions: {
    marginTop: theme.space(2),
  },
  modalBtn: {
    flex: 1,
  },
  formError: {
    color: theme.colors.danger,
  },
  fieldHint: {
    marginTop: theme.space(1),
  },
  segment: {
    borderRadius: theme.radius.md,
    backgroundColor: theme.colors.surfaceAlt,
    padding: theme.space(1),
  },
  segmentBtn: {
    flex: 1,
    alignItems: "center",
    paddingVertical: theme.space(2),
    borderRadius: theme.radius.sm,
  },
  segmentBtnActive: {
    backgroundColor: theme.colors.accent,
  },
  segmentText: {
    color: theme.colors.textDim,
    fontWeight: theme.font.weights.semibold,
  },
  segmentTextActive: {
    color: theme.colors.accentText,
  },
  headerAction: {
    paddingHorizontal: theme.space(2),
    paddingVertical: theme.space(1),
  },
  headerActionText: {
    color: theme.colors.accent,
    fontSize: theme.font.sizes.md,
    fontWeight: theme.font.weights.medium,
  },
  headerPlus: {
    color: theme.colors.accent,
    fontSize: theme.font.sizes.xxl,
    fontWeight: theme.font.weights.semibold,
    lineHeight: theme.font.sizes.xxl + 2,
  },
});

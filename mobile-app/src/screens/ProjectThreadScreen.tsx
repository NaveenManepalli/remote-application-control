/**
 * ProjectThreadScreen — the core chat thread for one project.
 *
 * On mount it subscribes to the project's live event stream (`openProject`) and
 * tears it down on unmount (`closeProject`). The folded {@link ProjectView} from
 * the store is projected into a conversation feed: assistant bubbles, a live
 * streaming bubble that coalesces `assistant.delta`s, dim thinking lines, compact
 * activity chips for tool / file / command events, collapsible result lines,
 * prominent permission cards with Approve / Deny, and run summary / error cards.
 * A composer is pinned to the bottom (send is disabled while a run is active; an
 * Interrupt affordance is offered instead).
 *
 * Actions go over REST via the store (`sendCommand`, `decide`, `interrupt`); the
 * WebSocket is used purely for the live event tail.
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
} from "react";
import {
  ActivityIndicator,
  Alert,
  Animated,
  FlatList,
  Pressable,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from "react-native";
import { useHeaderHeight } from "@react-navigation/elements";
import {
  AppButton,
  Caption,
  Card,
  Chip,
  EmptyState,
  KeyboardAvoider,
  Row,
  Screen,
  StatusDot,
} from "../components/ui";
import type { ThreadScreenProps } from "../navigation";
import {
  type PermissionBehavior,
  type PermissionMode,
  type PermissionRequestEvent,
  type RunResultEvent,
} from "../relay/protocol";
import {
  buildChatFeed,
  permissionInputText,
  type FeedItem,
} from "../chat/feed";
import {
  useAppStore,
  useProjects,
  useProjectView,
  useSentPrompts,
  useStreamStatus,
  type SendCommandOptions,
} from "../state/store";
import { statusColor, statusLabel, theme } from "../theme";

const { colors, font } = theme;

/* -------------------------------------------------------------------------- */
/*  Small formatting helpers                                                   */
/* -------------------------------------------------------------------------- */

/** Compact "tokens consumed" label (shown instead of a dollar cost). */
function formatTokens(n?: number): string {
  if (n === undefined || !Number.isFinite(n) || n < 0) return "— tokens";
  if (n < 1000) return `${n} tokens`;
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k tokens`;
  return `${(n / 1_000_000).toFixed(2)}M tokens`;
}

function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)}s`;
  const m = Math.floor(s / 60);
  return `${m}m ${Math.round(s % 60)}s`;
}

/* -------------------------------------------------------------------------- */
/*  Screen                                                                     */
/* -------------------------------------------------------------------------- */

export default function ProjectThreadScreen({
  navigation,
  route,
}: ThreadScreenProps): JSX.Element {
  const { projectId } = route.params;
  const headerHeight = useHeaderHeight();

  const view = useProjectView(projectId);
  const projects = useProjects();
  const project = useMemo(
    () => projects.find((p) => p.id === projectId),
    [projects, projectId],
  );
  const title = route.params.name ?? project?.name ?? "Project";

  const openProject = useAppStore((s) => s.openProject);
  const closeProject = useAppStore((s) => s.closeProject);
  const sendCommand = useAppStore((s) => s.sendCommand);
  const decide = useAppStore((s) => s.decide);
  const interrupt = useAppStore((s) => s.interrupt);
  const clearProjectChat = useAppStore((s) => s.clearProjectChat);

  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [deciding, setDeciding] = useState<string | null>(null);
  const [locallyDecided, setLocallyDecided] = useState<Record<string, PermissionBehavior>>({});

  // Send-command options (the relay + store already support these; surfaced here).
  const [showOptions, setShowOptions] = useState(false);
  const [resume, setResume] = useState(true); // continue the SDK session by default
  // "auto" by default: the SDK's model classifier auto-approves safe work and only
  // asks about risky steps — the low-friction experience for building from a phone.
  const [permissionMode, setPermissionMode] = useState<PermissionMode>("auto");
  const [model, setModel] = useState("");

  const streamStatus = useStreamStatus(projectId);

  const listRef = useRef<FlatList<FeedItem>>(null);

  /* --- subscribe to the live stream for this project's lifetime ---------- */
  useEffect(() => {
    openProject(projectId);
    return () => closeProject(projectId);
  }, [projectId, openProject, closeProject]);

  /* --- header: name + live status dot, Dashboard on the right ------------ */
  useLayoutEffect(() => {
    navigation.setOptions({
      headerTitle: () => (
        <Row gap={theme.space(2)} style={styles.headerTitle}>
          <StatusDot state={view.status} online={project?.online} />
          <Text style={styles.headerTitleText} numberOfLines={1}>
            {title}
          </Text>
        </Row>
      ),
      headerRight: () => (
        <Row gap={theme.space(3)}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Technical log"
            hitSlop={8}
            onPress={() => navigation.navigate("TechnicalLog", { projectId, name: title })}
            style={({ pressed }) => [styles.headerBtn, pressed && styles.pressed]}
          >
            <Text style={styles.headerBtnText}>📄</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Secrets"
            hitSlop={8}
            onPress={() => navigation.navigate("Secrets", { projectId, name: title })}
            style={({ pressed }) => [styles.headerBtn, pressed && styles.pressed]}
          >
            <Text style={styles.headerBtnText}>🔑</Text>
          </Pressable>
          <Pressable
            accessibilityRole="button"
            hitSlop={8}
            onPress={() => navigation.navigate("Dashboard", { projectId, name: title })}
            style={({ pressed }) => [styles.headerBtn, pressed && styles.pressed]}
          >
            <Text style={styles.headerBtnText}>Dashboard</Text>
          </Pressable>
        </Row>
      ),
    });
  }, [navigation, view.status, project?.online, title, projectId]);

  const sentPrompts = useSentPrompts(projectId);
  const feed = useMemo(
    () =>
      buildChatFeed(view.events, {
        sentPrompts,
        isRunning: view.status === "running",
      }),
    [view.events, sentPrompts, view.status],
  );

  /* --- keep the newest message in view ----------------------------------- */
  const scrollToEnd = useCallback(() => {
    listRef.current?.scrollToEnd({ animated: true });
  }, []);

  /* --- actions ----------------------------------------------------------- */
  const onSend = useCallback(async () => {
    const text = draft.trim();
    if (!text || sending) return;
    // Build the optional command knobs (resume/model/permissionMode).
    const opts: SendCommandOptions = {};
    if (resume && view.sessionId) opts.resume = view.sessionId;
    // Always send the mode (the default is "auto", not the runner's "default").
    opts.permissionMode = permissionMode;
    if (model.trim()) opts.model = model.trim();
    const hasOpts = Object.keys(opts).length > 0;

    setDraft("");
    setSending(true);
    setError(undefined);
    try {
      await sendCommand(projectId, text, hasOpts ? opts : undefined);
    } catch (err) {
      setDraft(text); // restore so the user can retry
      setError(err instanceof Error ? err.message : "Failed to send message.");
    } finally {
      setSending(false);
    }
  }, [draft, sending, sendCommand, projectId, resume, permissionMode, model, view.sessionId]);

  const onDecide = useCallback(
    async (runId: string, requestId: string, behavior: PermissionBehavior) => {
      setDeciding(requestId);
      setLocallyDecided((prev) => ({ ...prev, [requestId]: behavior }));
      setError(undefined);
      try {
        await decide(projectId, runId, requestId, behavior);
      } catch (err) {
        setLocallyDecided((prev) => {
          const next = { ...prev };
          delete next[requestId];
          return next;
        });
        setError(err instanceof Error ? err.message : "Failed to answer the prompt.");
      } finally {
        setDeciding(null);
      }
    },
    [decide, projectId],
  );

  const onInterrupt = useCallback(async () => {
    const runId = view.currentRunId;
    if (!runId) return;
    setError(undefined);
    try {
      await interrupt(projectId, runId);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to interrupt the run.");
    }
  }, [interrupt, projectId, view.currentRunId]);

  const onClearChat = useCallback(() => {
    Alert.alert(
      "Clear chat history?",
      "This deletes this project's messages on THIS device. It doesn't affect the project or its files, and new activity will still stream in.",
      [
        { text: "Cancel", style: "cancel" },
        { text: "Clear", style: "destructive", onPress: () => clearProjectChat(projectId) },
      ],
    );
  }, [clearProjectChat, projectId]);

  const renderItem = useCallback(
    ({ item }: { item: FeedItem }): JSX.Element | null => {
      switch (item.kind) {
        case "user":
          return <UserBubble text={item.text} />;
        case "assistant":
          return <Bubble text={item.text} />;
        case "streaming":
          return <Bubble text={item.text} streaming />;
        case "typing":
          return <TypingBubble />;
        // thinking / activity / result are technical — shown on the Log screen,
        // never in the friendly chat (buildChatFeed drops them). Kept defensively.
        case "thinking":
        case "activity":
        case "result":
          return null;
        case "permission": {
          const resolved = item.resolved ?? locallyDecided[item.event.requestId];
          return (
            <PermissionCard
              event={item.event}
              resolved={resolved}
              deciding={deciding === item.event.requestId}
              onDecide={onDecide}
            />
          );
        }
        case "runResult":
          return <RunResultCard event={item.event} hideText={item.hideText} />;
        case "runError":
          return <RunErrorCard message={item.event.message} />;
        default:
          return null;
      }
    },
    [locallyDecided, deciding, onDecide],
  );

  const isBusy = view.status !== "idle";

  return (
    <Screen edges={["left", "right", "bottom"]}>
      <KeyboardAvoider offset={headerHeight}>
        <FlatList
          ref={listRef}
          data={feed}
          keyExtractor={(item) => item.key}
          renderItem={renderItem}
          contentContainerStyle={[styles.list, feed.length === 0 && styles.listEmpty]}
          onContentSizeChange={scrollToEnd}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="interactive"
          ListEmptyComponent={
            <EmptyState
              glyph="💬"
              title="Start the conversation"
              subtitle="Send a task and watch it work — edits, commands, and approvals stream in here live."
            />
          }
        />

        {streamStatus === "reconnecting" ? (
          <View style={styles.reconnectBar}>
            <ActivityIndicator size="small" color={colors.warning} />
            <Caption tone="default" style={{ color: colors.warning }}>
              Reconnecting to live updates…
            </Caption>
          </View>
        ) : null}

        {error ? (
          <Pressable onPress={() => setError(undefined)} style={styles.errorBar}>
            <Text style={styles.errorText} numberOfLines={2}>
              {`${error}  ·  tap to dismiss`}
            </Text>
          </Pressable>
        ) : null}

        {showOptions ? (
          <OptionsPanel
            resume={resume}
            setResume={setResume}
            canResume={Boolean(view.sessionId)}
            permissionMode={permissionMode}
            setPermissionMode={setPermissionMode}
            model={model}
            setModel={setModel}
            onClear={onClearChat}
          />
        ) : null}

        {isBusy ? (
          <View style={styles.statusBar}>
            <Row gap={theme.space(2)}>
              <ActivityIndicator size="small" color={statusColor(view.status)} />
              <Caption tone="default" style={{ color: statusColor(view.status) }}>
                {statusLabel(view.status)}
              </Caption>
            </Row>
            {view.status === "running" && view.currentRunId ? (
              <Pressable onPress={onInterrupt} hitSlop={8} style={styles.interruptBtn}>
                <Text style={styles.interruptText}>Interrupt</Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}

        <Composer
          value={draft}
          onChangeText={setDraft}
          onSend={onSend}
          sending={sending}
          disabled={isBusy}
          optionsShown={showOptions}
          optionsActive={
            (resume && Boolean(view.sessionId)) ||
            permissionMode !== "auto" ||
            model.trim().length > 0
          }
          onToggleOptions={() => setShowOptions((v) => !v)}
        />
      </KeyboardAvoider>
    </Screen>
  );
}

/** The expandable send-options panel: continue-session, permission mode, model. */
function OptionsPanel({
  resume,
  setResume,
  canResume,
  permissionMode,
  setPermissionMode,
  model,
  setModel,
  onClear,
}: {
  resume: boolean;
  setResume: (v: boolean) => void;
  canResume: boolean;
  permissionMode: PermissionMode;
  setPermissionMode: (m: PermissionMode) => void;
  model: string;
  setModel: (m: string) => void;
  onClear: () => void;
}): JSX.Element {
  const MODES: Array<{ value: PermissionMode; label: string }> = [
    // "Auto" is the default: a model classifier auto-approves safe work (file
    // reads/writes, routine commands) and only asks you about genuinely risky
    // steps — so building doesn't drown you in approvals. "Ask" prompts on every
    // step; "Accept edits" auto-approves file edits but still asks on commands.
    { value: "auto", label: "Auto" },
    { value: "default", label: "Ask" },
    { value: "acceptEdits", label: "Accept edits" },
    { value: "plan", label: "Plan" },
  ];
  return (
    <View style={styles.optionsPanel}>
      <Row justify="space-between" style={styles.optionRow}>
        <View style={styles.flex}>
          <Text style={styles.optionLabel}>Continue conversation</Text>
          <Caption tone="faint">
            {canResume ? "Resume the current session" : "Starts after the first run"}
          </Caption>
        </View>
        <Switch
          accessibilityLabel="Continue conversation"
          value={resume && canResume}
          onValueChange={setResume}
          disabled={!canResume}
          trackColor={{ true: colors.accent, false: colors.border }}
        />
      </Row>

      <View style={styles.optionRow}>
        <Text style={styles.optionLabel}>Permissions</Text>
        <Row gap={theme.space(2)} style={styles.segment}>
          {MODES.map((m) => {
            const active = permissionMode === m.value;
            return (
              <Pressable
                key={m.value}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                accessibilityLabel={`Permission mode: ${m.label}`}
                onPress={() => setPermissionMode(m.value)}
                style={[styles.segmentBtn, active && styles.segmentBtnActive]}
              >
                <Text style={[styles.segmentText, active && styles.segmentTextActive]}>
                  {m.label}
                </Text>
              </Pressable>
            );
          })}
        </Row>
      </View>

      <View style={styles.optionRow}>
        <Text style={styles.optionLabel}>Model (optional)</Text>
        <TextInput
          accessibilityLabel="Model"
          style={styles.modelInput}
          value={model}
          onChangeText={setModel}
          placeholder="default (claude-…)"
          placeholderTextColor={colors.textFaint}
          autoCapitalize="none"
          autoCorrect={false}
        />
      </View>

      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Clear chat history"
        onPress={onClear}
        style={({ pressed }) => [styles.clearRow, pressed && styles.pressed]}
      >
        <Text style={styles.clearText}>🗑  Clear chat history</Text>
      </Pressable>
    </View>
  );
}

/* -------------------------------------------------------------------------- */
/*  Sub-components                                                             */
/* -------------------------------------------------------------------------- */

function Bubble({ text, streaming }: { text: string; streaming?: boolean }): JSX.Element {
  return (
    <View style={styles.bubble}>
      <Text style={styles.bubbleText}>{text}</Text>
      {streaming ? (
        <Row gap={theme.space(1.5)} style={styles.bubbleFooter}>
          <ActivityIndicator size="small" color={colors.accent} />
          <Caption tone="faint">streaming…</Caption>
        </Row>
      ) : null}
    </View>
  );
}

/** The user's own message — a right-aligned accent bubble (WhatsApp style). */
function UserBubble({ text }: { text: string }): JSX.Element {
  return (
    <View style={styles.userBubbleWrap}>
      <View style={styles.userBubble}>
        <Text style={styles.userBubbleText}>{text}</Text>
      </View>
    </View>
  );
}

/** A three-dot "typing" indicator shown while the agent is working. */
function TypingBubble(): JSX.Element {
  const dots = useRef([
    new Animated.Value(0.3),
    new Animated.Value(0.3),
    new Animated.Value(0.3),
  ]).current;
  useEffect(() => {
    const anims = dots.map((d, i) =>
      Animated.loop(
        Animated.sequence([
          Animated.delay(i * 160),
          // JS driver (useNativeDriver:false) so it also runs under react-native-web.
          Animated.timing(d, { toValue: 1, duration: 320, useNativeDriver: false }),
          Animated.timing(d, { toValue: 0.3, duration: 320, useNativeDriver: false }),
        ]),
      ),
    );
    anims.forEach((a) => a.start());
    return () => anims.forEach((a) => a.stop());
  }, [dots]);
  return (
    <View style={styles.bubble} accessibilityLabel="Assistant is working">
      <Row gap={theme.space(1)}>
        {dots.map((d, i) => (
          <Animated.View key={i} style={[styles.typingDot, { opacity: d }]} />
        ))}
      </Row>
    </View>
  );
}

function PermissionCard({
  event,
  resolved,
  deciding,
  onDecide,
}: {
  event: PermissionRequestEvent;
  resolved?: PermissionBehavior;
  deciding: boolean;
  onDecide: (runId: string, requestId: string, behavior: PermissionBehavior) => void;
}): JSX.Element {
  return (
    <Card style={[styles.permCard, resolved ? styles.permCardResolved : null]} padded>
      <Row justify="space-between">
        <Row gap={theme.space(1.5)}>
          <Text style={styles.permGlyph}>🔐</Text>
          <Text style={styles.permTitle} numberOfLines={1}>
            {event.toolName}
          </Text>
        </Row>
        {resolved ? (
          <Text
            style={[
              styles.permResolvedTag,
              { color: resolved === "allow" ? colors.success : colors.danger },
            ]}
          >
            {resolved === "allow" ? "Approved" : "Denied"}
          </Text>
        ) : (
          <Caption tone="faint">Needs approval</Caption>
        )}
      </Row>

      <View style={styles.permInput}>
        <Text style={styles.permInputText} numberOfLines={6}>
          {permissionInputText(event.input)}
        </Text>
      </View>

      {resolved ? null : (
        <Row gap={theme.space(2)} style={styles.permActions}>
          <AppButton
            title="Deny"
            variant="danger"
            style={styles.permBtn}
            loading={deciding}
            onPress={() => onDecide(event.runId, event.requestId, "deny")}
          />
          <AppButton
            title="Approve"
            variant="primary"
            style={styles.permBtn}
            loading={deciding}
            onPress={() => onDecide(event.runId, event.requestId, "allow")}
          />
        </Row>
      )}
    </Card>
  );
}

function RunResultCard({
  event,
  hideText,
}: {
  event: RunResultEvent;
  hideText?: boolean;
}): JSX.Element {
  const ok = !event.isError;
  const accent = ok ? colors.success : colors.danger;
  return (
    <Card style={[styles.runCard, { borderColor: accent }]} padded>
      <Row justify="space-between">
        <Row gap={theme.space(1.5)}>
          <Text style={[styles.runGlyph, { color: accent }]}>{ok ? "✓" : "✗"}</Text>
          <Text style={[styles.runTitle, { color: accent }]}>
            {ok ? "Run complete" : "Run finished with errors"}
          </Text>
        </Row>
        <Caption tone="faint">{event.subtype}</Caption>
      </Row>

      {/* Skip the result text when it just repeats the last chat bubble. */}
      {!hideText && event.result && event.result.trim().length > 0 ? (
        <Text style={styles.runResultText}>{event.result}</Text>
      ) : null}

      <Row gap={theme.space(2)} wrap style={styles.runStats}>
        <Chip glyph="≡" text={`${event.numTurns} turns`} tone="default" />
        <Chip glyph="◆" text={formatTokens(event.totalTokens)} tone="default" />
        <Chip glyph="⏱" text={formatDuration(event.durationMs)} tone="default" />
      </Row>
    </Card>
  );
}

function RunErrorCard({ message }: { message: string }): JSX.Element {
  return (
    <Card style={styles.errorCard} padded>
      <Row gap={theme.space(1.5)} align="flex-start">
        <Text style={styles.errorCardGlyph}>⚠</Text>
        <View style={styles.flex}>
          <Text style={styles.errorCardTitle}>Run error</Text>
          <Text style={styles.errorCardText}>{message}</Text>
        </View>
      </Row>
    </Card>
  );
}

function Composer({
  value,
  onChangeText,
  onSend,
  sending,
  disabled,
  optionsShown,
  optionsActive,
  onToggleOptions,
}: {
  value: string;
  onChangeText: (t: string) => void;
  onSend: () => void;
  sending: boolean;
  disabled: boolean;
  optionsShown: boolean;
  optionsActive: boolean;
  onToggleOptions: () => void;
}): JSX.Element {
  const canSend = value.trim().length > 0 && !disabled && !sending;
  return (
    <View style={styles.composer}>
      <Pressable
        onPress={onToggleOptions}
        hitSlop={8}
        accessibilityRole="button"
        accessibilityLabel="Send options"
        style={({ pressed }) => [
          styles.optionsToggle,
          (optionsShown || optionsActive) && styles.optionsToggleActive,
          pressed && styles.pressed,
        ]}
      >
        <Text style={styles.optionsToggleText}>⚙</Text>
      </Pressable>
      <TextInput
        style={styles.composerInput}
        value={value}
        onChangeText={onChangeText}
        placeholder={disabled ? "Working… interrupt to send a new task" : "Send a task…"}
        placeholderTextColor={colors.textFaint}
        multiline
        editable={!sending}
        textAlignVertical="top"
      />
      <AppButton
        title="Send"
        onPress={onSend}
        disabled={!canSend}
        loading={sending}
        style={styles.composerSend}
      />
    </View>
  );
}

/* -------------------------------------------------------------------------- */
/*  Styles                                                                     */
/* -------------------------------------------------------------------------- */

const styles = StyleSheet.create({
  flex: {
    flex: 1,
  },
  pressed: {
    opacity: 0.6,
  },

  /* header */
  headerTitle: {
    maxWidth: 240,
  },
  headerTitleText: {
    color: colors.text,
    fontSize: font.sizes.lg,
    fontWeight: font.weights.semibold,
    flexShrink: 1,
  },
  headerBtn: {
    paddingHorizontal: theme.space(1),
    paddingVertical: theme.space(1),
  },
  headerBtnText: {
    color: colors.accent,
    fontSize: font.sizes.md,
    fontWeight: font.weights.semibold,
  },

  /* feed list */
  list: {
    padding: theme.space(3),
    gap: theme.space(2),
    flexGrow: 1,
  },
  listEmpty: {
    justifyContent: "center",
  },

  /* assistant bubble */
  bubble: {
    alignSelf: "flex-start",
    maxWidth: "92%",
    backgroundColor: colors.surface,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    borderRadius: theme.radius.lg,
    paddingHorizontal: theme.space(3.5),
    paddingVertical: theme.space(3),
  },
  bubbleText: {
    color: colors.text,
    fontSize: font.sizes.md,
    lineHeight: font.sizes.md * 1.45,
  },
  bubbleFooter: {
    marginTop: theme.space(2),
  },

  /* user's own message — right-aligned accent bubble */
  userBubbleWrap: {
    alignItems: "flex-end",
  },
  userBubble: {
    alignSelf: "flex-end",
    maxWidth: "92%",
    backgroundColor: colors.accent,
    borderRadius: theme.radius.lg,
    paddingHorizontal: theme.space(3.5),
    paddingVertical: theme.space(3),
  },
  userBubbleText: {
    color: colors.accentText,
    fontSize: font.sizes.md,
    lineHeight: font.sizes.md * 1.45,
  },

  /* typing indicator dots */
  typingDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
    backgroundColor: colors.textDim,
  },

  /* permission card */
  permCard: {
    alignSelf: "stretch",
    borderColor: colors.warning,
    gap: theme.space(3),
  },
  permCardResolved: {
    borderColor: colors.border,
    opacity: 0.8,
  },
  permGlyph: {
    fontSize: font.sizes.lg,
  },
  permTitle: {
    color: colors.text,
    fontSize: font.sizes.md,
    fontWeight: font.weights.semibold,
    flexShrink: 1,
  },
  permResolvedTag: {
    fontSize: font.sizes.sm,
    fontWeight: font.weights.semibold,
  },
  permInput: {
    backgroundColor: colors.surfaceAlt,
    borderRadius: theme.radius.sm,
    paddingHorizontal: theme.space(2.5),
    paddingVertical: theme.space(2),
  },
  permInputText: {
    color: colors.textDim,
    fontSize: font.sizes.sm,
    lineHeight: font.sizes.sm * 1.45,
  },
  permActions: {
    justifyContent: "flex-end",
  },
  permBtn: {
    flex: 1,
    minHeight: 44,
    paddingHorizontal: theme.space(3),
  },

  /* run result card */
  runCard: {
    alignSelf: "stretch",
    gap: theme.space(3),
  },
  runGlyph: {
    fontSize: font.sizes.lg,
    fontWeight: font.weights.bold,
  },
  runTitle: {
    fontSize: font.sizes.md,
    fontWeight: font.weights.semibold,
  },
  runResultText: {
    color: colors.text,
    fontSize: font.sizes.md,
    lineHeight: font.sizes.md * 1.45,
  },
  runStats: {
    marginTop: theme.space(1),
  },

  /* run error card */
  errorCard: {
    alignSelf: "stretch",
    borderColor: colors.danger,
  },
  errorCardGlyph: {
    color: colors.danger,
    fontSize: font.sizes.lg,
  },
  errorCardTitle: {
    color: colors.danger,
    fontSize: font.sizes.md,
    fontWeight: font.weights.semibold,
    marginBottom: theme.space(1),
  },
  errorCardText: {
    color: colors.text,
    fontSize: font.sizes.sm,
    lineHeight: font.sizes.sm * 1.45,
  },

  /* transient error bar */
  errorBar: {
    backgroundColor: colors.surfaceAlt,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.danger,
    paddingHorizontal: theme.space(4),
    paddingVertical: theme.space(2.5),
  },
  errorText: {
    color: colors.danger,
    fontSize: font.sizes.sm,
  },

  /* busy status bar */
  statusBar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    backgroundColor: colors.surface,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.border,
    paddingHorizontal: theme.space(4),
    paddingVertical: theme.space(2.5),
  },
  interruptBtn: {
    paddingHorizontal: theme.space(2),
    paddingVertical: theme.space(1),
  },
  interruptText: {
    color: colors.danger,
    fontSize: font.sizes.sm,
    fontWeight: font.weights.semibold,
  },

  /* reconnecting banner */
  reconnectBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.space(2),
    backgroundColor: colors.surfaceAlt,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.warning,
    paddingHorizontal: theme.space(4),
    paddingVertical: theme.space(2),
  },

  /* send-options panel */
  optionsPanel: {
    backgroundColor: colors.surface,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.border,
    paddingHorizontal: theme.space(4),
    paddingVertical: theme.space(3),
    gap: theme.space(3),
  },
  optionRow: {
    gap: theme.space(1.5),
  },
  optionLabel: {
    color: colors.text,
    fontSize: font.sizes.sm,
    fontWeight: font.weights.semibold,
  },
  segment: {
    marginTop: theme.space(1),
  },
  segmentBtn: {
    paddingHorizontal: theme.space(3),
    paddingVertical: theme.space(1.5),
    borderRadius: theme.radius.sm,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    backgroundColor: colors.surfaceAlt,
  },
  segmentBtnActive: {
    borderColor: colors.accent,
    backgroundColor: colors.surface,
  },
  segmentText: {
    color: colors.textDim,
    fontSize: font.sizes.sm,
    fontWeight: font.weights.medium,
  },
  segmentTextActive: {
    color: colors.accent,
  },
  modelInput: {
    marginTop: theme.space(1),
    paddingHorizontal: theme.space(3),
    paddingVertical: theme.space(2),
    backgroundColor: colors.surfaceAlt,
    borderRadius: theme.radius.sm,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    color: colors.text,
    fontSize: font.sizes.sm,
  },
  clearRow: {
    marginTop: theme.space(3),
    paddingTop: theme.space(3),
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.border,
    alignItems: "center",
  },
  clearText: {
    color: colors.danger,
    fontSize: font.sizes.sm,
    fontWeight: font.weights.semibold,
  },

  /* composer */
  composer: {
    flexDirection: "row",
    alignItems: "flex-end",
    gap: theme.space(2),
    padding: theme.space(3),
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.border,
    backgroundColor: colors.surface,
  },
  optionsToggle: {
    minHeight: 48,
    minWidth: 44,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: theme.radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    backgroundColor: colors.surfaceAlt,
  },
  optionsToggleActive: {
    borderColor: colors.accent,
  },
  optionsToggleText: {
    fontSize: font.sizes.lg,
  },
  composerInput: {
    flex: 1,
    minHeight: 48,
    maxHeight: 140,
    paddingHorizontal: theme.space(3.5),
    paddingVertical: theme.space(3),
    backgroundColor: colors.surfaceAlt,
    borderRadius: theme.radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    color: colors.text,
    fontSize: font.sizes.md,
  },
  composerSend: {
    minHeight: 48,
    paddingHorizontal: theme.space(4),
  },
});

/**
 * TechnicalLogScreen — the FULL developer stream for one project.
 *
 * The friendly chat (ProjectThreadScreen) shows only the assistant's plain-English
 * prose + approvals; this screen shows EVERYTHING — the assistant's text and
 * thinking, every tool call / file edit / command and its output, permission
 * requests + decisions, and run results/errors — as a dense, scannable log. It is
 * reached from the 📄 button in the Thread header and reads the same event log
 * ({@link buildLogFeed}); it never mutates state (approvals happen in the chat).
 *
 * Nothing is dropped or truncated — the log holds the complete run history.
 */

import { useEffect, useMemo, useRef, type JSX } from "react";
import { FlatList, StyleSheet, Text, View } from "react-native";

import { Caption, Chip, EmptyState, Row, Screen } from "../components/ui";
import type { TechnicalLogScreenProps } from "../navigation";
import { buildLogFeed, permissionInputText, type FeedItem } from "../chat/feed";
import { useProjectView } from "../state/store";
import { theme } from "../theme";

const { colors, font } = theme;

export default function TechnicalLogScreen({
  route,
}: TechnicalLogScreenProps): JSX.Element {
  const { projectId } = route.params;
  const view = useProjectView(projectId);
  // The Thread (mounted below this screen in the stack) owns the live subscription,
  // so we only READ the folded view here — no open/close, no side effects.
  const feed = useMemo(() => buildLogFeed(view.events), [view.events]);

  const listRef = useRef<FlatList<FeedItem>>(null);
  useEffect(() => {
    if (feed.length > 0) {
      const t = setTimeout(() => listRef.current?.scrollToEnd({ animated: true }), 50);
      return () => clearTimeout(t);
    }
    return undefined;
  }, [feed.length]);

  if (feed.length === 0) {
    return (
      <Screen edges={["left", "right", "bottom"]}>
        <EmptyState
          title="No activity yet"
          subtitle="Send a task in the chat; every command, file edit, and tool result the agent runs will stream here."
        />
      </Screen>
    );
  }

  return (
    <Screen edges={["left", "right", "bottom"]}>
      <FlatList
        ref={listRef}
        data={feed}
        keyExtractor={(item) => item.key}
        renderItem={({ item }) => <LogRow item={item} />}
        contentContainerStyle={styles.list}
        onContentSizeChange={() => listRef.current?.scrollToEnd({ animated: false })}
      />
    </Screen>
  );
}

/* -------------------------------------------------------------------------- */
/*  One log row per feed item                                                  */
/* -------------------------------------------------------------------------- */

function LogRow({ item }: { item: FeedItem }): JSX.Element | null {
  switch (item.kind) {
    case "user":
      return <Line glyph="›" label="you" text={item.text} tone="you" />;
    case "assistant":
    case "streaming":
      return <Line glyph="🤖" label="assistant" text={item.text} tone="assistant" />;
    case "thinking":
      return <Line glyph="💭" label="thinking" text={item.text} tone="dim" />;
    case "activity":
      return (
        <View style={styles.chipRow}>
          <Chip glyph={item.glyph} text={item.label} tone={item.tone} />
        </View>
      );
    case "result":
      return (
        <Line
          glyph={item.ok ? "↳" : "⚠"}
          label={item.ok ? "output" : "failed"}
          text={item.content.trim() || (item.ok ? "(no output)" : "(failed)")}
          tone={item.ok ? "dim" : "error"}
        />
      );
    case "permission":
      return (
        <Line
          glyph="🔒"
          label={`permission · ${item.event.toolName}`}
          text={
            permissionInputText(item.event.input) +
            (item.resolved ? `  →  ${item.resolved}` : "  →  (pending)")
          }
          tone={item.resolved === "deny" ? "error" : "you"}
        />
      );
    case "runResult":
      return (
        <Line
          glyph="✓"
          label="run complete"
          text={`${item.event.numTurns} turns · $${(item.event.totalCostUsd ?? 0).toFixed(4)} · ${item.event.durationMs}ms`}
          tone="ok"
        />
      );
    case "runError":
      return <Line glyph="⚠" label="run error" text={item.event.message} tone="error" />;
    case "typing":
      return null; // typing is a chat-only affordance
    default:
      return null;
  }
}

const TONE_COLORS: Record<string, string> = {
  you: colors.accent,
  assistant: colors.text,
  dim: colors.textDim,
  ok: colors.online ?? colors.accent,
  error: colors.danger,
};

function Line({
  glyph,
  label,
  text,
  tone,
}: {
  glyph: string;
  label: string;
  text: string;
  tone: keyof typeof TONE_COLORS;
}): JSX.Element {
  const color = TONE_COLORS[tone] ?? colors.text;
  return (
    <View style={styles.row}>
      <Row gap={theme.space(1.5)} align="flex-start">
        <Text style={styles.glyph}>{glyph}</Text>
        <View style={styles.rowBody}>
          <Caption tone="faint" style={styles.label}>
            {label}
          </Caption>
          <Text style={[styles.text, { color }]}>{text}</Text>
        </View>
      </Row>
    </View>
  );
}

const styles = StyleSheet.create({
  list: {
    padding: theme.space(3),
    gap: theme.space(2),
  },
  row: {
    borderLeftWidth: 2,
    borderLeftColor: colors.border,
    paddingLeft: theme.space(2.5),
  },
  rowBody: {
    flex: 1,
  },
  glyph: {
    fontSize: font.sizes.sm,
    width: 18,
    textAlign: "center",
  },
  label: {
    textTransform: "uppercase",
    letterSpacing: 0.5,
    fontSize: font.sizes.xs,
  },
  text: {
    fontSize: font.sizes.sm,
    lineHeight: font.sizes.sm * 1.4,
  },
  chipRow: {
    paddingLeft: theme.space(2.5),
    alignItems: "flex-start",
  },
});

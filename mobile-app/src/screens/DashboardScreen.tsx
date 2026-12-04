/**
 * DashboardScreen — the in-chat, per-project LIVE MONITOR.
 *
 * Reached from the Thread header (one project = one thread + its own dashboard).
 * Everything on this screen is derived PURELY from the folded event view
 * (`useProjectView`) — no external fetch. The Thread screen owns the stream
 * lifecycle; here we only ensure the stream exists (idempotent `openProject`)
 * and never close it, so navigating back and forth keeps the live tail intact.
 *
 * Layout: a status card (current state + latest activity), a "latest run" card
 * (subtype ✓/✗, cost, turns, duration, result text), a grid of stat tiles, a
 * thin activity-mix bar, and a recent-activity chip list — all high-contrast on
 * the shared dark theme, styled only with theme tokens.
 */

import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from "react";
import { ScrollView, StyleSheet, Text, View } from "react-native";
import {
  AppButton,
  Caption,
  Card,
  Chip,
  Divider,
  Row,
  Screen,
  StatusDot,
  type ChipTone,
} from "../components/ui";
import type { DashboardScreenProps } from "../navigation";
import { isEvent, type AppServerStatus, type RunnerEvent } from "../relay/protocol";
import { useAppStore, useProjectView } from "../state/store";
import { statusColor, statusLabel, theme } from "../theme";

const { colors } = theme;

/** How many recent activity items to surface. */
const RECENT_LIMIT = 8;

/* -------------------------------------------------------------------------- */
/*  Screen                                                                    */
/* -------------------------------------------------------------------------- */

export default function DashboardScreen({
  navigation,
  route,
}: DashboardScreenProps): JSX.Element {
  const { projectId, name } = route.params;
  const view = useProjectView(projectId);
  const openProject = useAppStore((s) => s.openProject);
  // `online` lives on the registry row, not the folded view — look it up.
  const online = useAppStore(
    (s) => s.projects.find((p) => p.id === projectId)?.online ?? false,
  );
  const projectName =
    name ??
    useAppStore.getState().projects.find((p) => p.id === projectId)?.name ??
    "Project";

  const { events, stats, status, lastResult, sessionId } = view;

  // Ensure the live stream exists even if this screen were opened first. The
  // Thread screen owns closing it, so we deliberately register NO cleanup here.
  useEffect(() => {
    openProject(projectId);
  }, [projectId, openProject]);

  const activity = useMemo(() => latestActivity(events), [events]);

  const recent = useMemo(() => {
    const items: ActivityItem[] = [];
    for (const e of events) {
      const info = describeEvent(e);
      if (info) items.push({ key: `${e.runId}:${e.seq}`, ts: e.ts, ...info });
    }
    return items.slice(-RECENT_LIMIT).reverse();
  }, [events]);

  const mix = useMemo(() => activityMix(events), [events]);

  const lastActivityAt = stats.lastActivity ? formatTime(stats.lastActivity) : null;

  return (
    <Screen edges={["bottom", "left", "right"]}>
      <ScrollView
        contentContainerStyle={styles.content}
        showsVerticalScrollIndicator={false}
      >
        {/* Header ---------------------------------------------------------- */}
        <View style={styles.header}>
          <Text style={styles.title} numberOfLines={1}>
            {projectName}
          </Text>
          <Caption tone="faint">Dashboard · live monitor</Caption>
        </View>

        {/* Status card ----------------------------------------------------- */}
        <Card>
          <Row justify="space-between" align="flex-start">
            <Row gap={theme.space(2.5)} style={styles.statusMain}>
              <StatusDot state={status} online={online} size={12} />
              <View style={styles.statusText}>
                <Text style={[styles.statusLabel, { color: statusColor(status) }]}>
                  {statusLabel(status)}
                </Text>
                <Caption tone="faint" numberOfLines={2}>
                  {activity ?? "Waiting for activity…"}
                </Caption>
              </View>
            </Row>
            <View style={styles.statusSide}>
              <Chip
                text={online ? "Online" : "Offline"}
                glyph="●"
                tone={online ? "success" : "danger"}
              />
              {lastActivityAt ? (
                <Caption tone="faint" style={styles.updatedAt}>
                  Updated {lastActivityAt}
                </Caption>
              ) : null}
            </View>
          </Row>
        </Card>

        {/* Latest run card ------------------------------------------------- */}
        <Card>
          <Caption tone="dim">Latest run</Caption>
          {lastResult ? (
            <View style={styles.runBody}>
              <Row gap={theme.space(2.5)} align="center">
                <Text
                  style={[
                    styles.runGlyph,
                    { color: lastResult.isError ? colors.danger : colors.success },
                  ]}
                >
                  {lastResult.isError ? "✗" : "✓"}
                </Text>
                <View style={styles.runHeadText}>
                  <Text style={styles.runSubtype} numberOfLines={1}>
                    {lastResult.subtype || (lastResult.isError ? "error" : "success")}
                  </Text>
                  <Caption tone="faint">
                    {lastResult.isError ? "Completed with an error" : "Completed successfully"}
                  </Caption>
                </View>
              </Row>

              <Divider style={styles.runDivider} />

              <Row justify="space-between">
                <MiniStat label="Tokens" value={formatTokens(lastResult.totalTokens)} />
                <MiniStat label="Turns" value={String(lastResult.numTurns)} />
                <MiniStat label="Duration" value={formatDuration(lastResult.durationMs)} />
              </Row>

              {lastResult.result ? (
                <Caption tone="default" numberOfLines={5} style={styles.runResult}>
                  {lastResult.result}
                </Caption>
              ) : null}
            </View>
          ) : (
            <Caption tone="faint" style={styles.emptyLine}>
              No completed runs yet — send a prompt from the thread to start one.
            </Caption>
          )}
        </Card>

        {/* Stat tiles ------------------------------------------------------ */}
        <View style={styles.grid}>
          <StatTile label="Runs this session" value={String(stats.runs)} />
          <StatTile label="Total tokens" value={formatTokens(stats.totalTokens)} />
          <StatTile label="Events" value={String(stats.events)} />
          <StatTile label="Session" value={shortId(sessionId)} mono />
        </View>

        {/* App server (start/stop the built app's dev server) --------------- */}
        <AppServerCard projectId={projectId} online={online} />

        {/* Activity mix (thin bar) ----------------------------------------- */}
        {mix.total > 0 ? (
          <Card>
            <Caption tone="dim">Activity mix</Caption>
            <View style={styles.bar} accessibilityRole="image" accessibilityLabel="Activity mix">
              {MIX_SEGMENTS.map((seg) => {
                const count = mix[seg.key];
                if (count <= 0) return null;
                return (
                  <View
                    key={seg.key}
                    style={{ flexGrow: count, backgroundColor: seg.color }}
                  />
                );
              })}
            </View>
            <Row wrap gap={theme.space(3)} style={styles.legend}>
              {MIX_SEGMENTS.map((seg) => (
                <Row key={seg.key} gap={theme.space(1.5)}>
                  <View style={[styles.legendDot, { backgroundColor: seg.color }]} />
                  <Caption tone="faint">
                    {seg.label} {mix[seg.key]}
                  </Caption>
                </Row>
              ))}
            </Row>
          </Card>
        ) : null}

        {/* Recent activity ------------------------------------------------- */}
        <Card>
          <Caption tone="dim">Recent activity</Caption>
          {recent.length > 0 ? (
            <View style={styles.activityList}>
              {recent.map((item) => (
                <Row key={item.key} justify="space-between" style={styles.activityRow}>
                  <Chip
                    text={item.label}
                    glyph={item.glyph}
                    tone={item.tone}
                    style={styles.activityChip}
                  />
                  <Caption tone="faint" style={styles.activityTime}>
                    {formatTime(item.ts)}
                  </Caption>
                </Row>
              ))}
            </View>
          ) : (
            <Caption tone="faint" style={styles.emptyLine}>
              No tool, file, or command activity captured yet.
            </Caption>
          )}
        </Card>

        {/* Footnote -------------------------------------------------------- */}
        <Caption tone="faint" style={styles.footnote}>
          Live monitor derived from the event stream. Phase 5 will wire the full
          dashboard.html completion metrics to the event store.
        </Caption>

        {/* Back to thread -------------------------------------------------- */}
        <AppButton
          title="Back to thread"
          variant="ghost"
          leftGlyph="‹"
          onPress={() => navigation.goBack()}
          style={styles.backBtn}
        />
      </ScrollView>
    </Screen>
  );
}

/* -------------------------------------------------------------------------- */
/*  Sub-components                                                            */
/* -------------------------------------------------------------------------- */

/**
 * Start / stop the project's built app (its dev server), from the phone. Fetches
 * status on mount; Start/Stop call the runner through the relay and reflect the
 * returned status. Disabled while the runner is offline.
 */
function AppServerCard({
  projectId,
  online,
}: {
  projectId: string;
  online: boolean;
}): JSX.Element {
  const appServerStatus = useAppStore((s) => s.appServerStatus);
  const appServerStart = useAppStore((s) => s.appServerStart);
  const appServerStop = useAppStore((s) => s.appServerStop);
  const [status, setStatus] = useState<AppServerStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      setStatus(await appServerStatus(projectId));
      setError(null);
    } catch (e) {
      setError(errText(e));
    }
  }, [projectId, appServerStatus]);

  useEffect(() => {
    if (online) void refresh();
  }, [online, refresh]);

  const act = useCallback(
    async (fn: () => Promise<AppServerStatus>) => {
      setBusy(true);
      setError(null);
      try {
        setStatus(await fn());
      } catch (e) {
        setError(errText(e));
      } finally {
        setBusy(false);
      }
    },
    [],
  );

  // After Start, a dev server (esp. Next.js) can take ~30s to bind its port, so
  // start() returns before the ports are up. Re-poll a few times to fill them in.
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; }, []);
  const startAndPoll = useCallback(async () => {
    await act(() => appServerStart(projectId));
    for (const delay of [5000, 12000, 22000, 32000]) {
      setTimeout(() => { if (mounted.current) void refresh(); }, delay);
    }
  }, [act, appServerStart, projectId, refresh]);

  const running = status?.running ?? false;
  const ports = status?.ports ?? (status?.port ? [status.port] : []);
  const subtitle = running
    ? ports.length > 0
      ? `Running · ${ports.map((p) => `localhost:${p}`).join(" · ")}`
      : "Starting… (pull Refresh in a moment)"
    : status
      ? "Stopped"
      : online
        ? "Checking…"
        : "Runner offline";

  return (
    <Card>
      <Row justify="space-between" align="center">
        <View style={styles.flexOne}>
          <Text style={styles.appTitle}>App server</Text>
          <Caption tone="faint">{subtitle}</Caption>
        </View>
        <StatusDot state={running ? "running" : "idle"} online={online} size={12} />
      </Row>

      {status?.command ? (
        <Caption tone="dim" style={styles.appCommand}>
          {status.command}
        </Caption>
      ) : null}
      {error ? <Text style={styles.appError}>{error}</Text> : null}

      <Row gap={theme.space(2)} style={styles.appButtons}>
        {/* Both buttons are ALWAYS shown; the one that doesn't apply is greyed
            out (Start disabled while running, Stop disabled while stopped). */}
        <AppButton
          title="Start"
          variant="primary"
          leftGlyph="▶"
          loading={busy && !running}
          disabled={!online || running || busy}
          onPress={() => void startAndPoll()}
          style={styles.flexOne}
        />
        <AppButton
          title="Stop"
          variant="danger"
          loading={busy && running}
          disabled={!online || !running || busy}
          onPress={() => void act(() => appServerStop(projectId))}
          style={styles.flexOne}
        />
        <AppButton
          title="Refresh"
          variant="ghost"
          disabled={busy || !online}
          onPress={() => void refresh()}
        />
      </Row>
    </Card>
  );
}

function StatTile({
  label,
  value,
  mono = false,
}: {
  label: string;
  value: string;
  mono?: boolean;
}): JSX.Element {
  return (
    <Card style={styles.tile}>
      <Text style={[styles.tileValue, mono && styles.tileValueMono]} numberOfLines={1}>
        {value}
      </Text>
      <Caption tone="faint" numberOfLines={1}>
        {label}
      </Caption>
    </Card>
  );
}

function MiniStat({ label, value }: { label: string; value: string }): JSX.Element {
  return (
    <View style={styles.miniStat}>
      <Text style={styles.miniStatValue} numberOfLines={1}>
        {value}
      </Text>
      <Caption tone="faint">{label}</Caption>
    </View>
  );
}

/* -------------------------------------------------------------------------- */
/*  Derivations (pure helpers)                                                */
/* -------------------------------------------------------------------------- */

interface ActivityInfo {
  glyph: string;
  tone: ChipTone;
  label: string;
}

interface ActivityItem extends ActivityInfo {
  key: string;
  ts: string;
}

/** Map a "meaningful" event to a chip; returns null for events we don't list. */
function describeEvent(e: RunnerEvent): ActivityInfo | null {
  if (isEvent(e, "tool.use")) {
    return { glyph: "⚙", tone: "accent", label: e.name };
  }
  if (isEvent(e, "file.edit")) {
    return { glyph: "✎", tone: "success", label: `${capitalize(e.kind)} ${basename(e.path)}` };
  }
  if (isEvent(e, "command.run")) {
    return { glyph: "❯", tone: "warning", label: e.command };
  }
  if (isEvent(e, "run.result")) {
    return {
      glyph: e.isError ? "✗" : "✓",
      tone: e.isError ? "danger" : "success",
      label: `Run ${e.subtype || (e.isError ? "error" : "done")}`,
    };
  }
  return null;
}

/** The single most-recent human-readable activity line, scanning newest-first. */
function latestActivity(events: readonly RunnerEvent[]): string | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (isEvent(e, "tool.use")) return `Using ${e.name}`;
    if (isEvent(e, "file.edit")) return `${capitalize(e.kind)} ${basename(e.path)}`;
    if (isEvent(e, "command.run")) return `$ ${truncate(e.command, 100)}`;
    if (isEvent(e, "command.output")) return `Command ${e.ok ? "finished" : "failed"}`;
    if (isEvent(e, "assistant.message")) return truncate(e.text, 120);
    if (isEvent(e, "assistant.delta")) return truncate(e.text, 120);
    if (isEvent(e, "thinking.delta")) return "Thinking…";
    if (isEvent(e, "run.result")) return e.isError ? "Run failed" : "Run complete";
    if (isEvent(e, "run.error")) return truncate(e.message, 120);
    if (isEvent(e, "run.started")) return "Run started";
  }
  return null;
}

interface ActivityMix {
  tools: number;
  files: number;
  commands: number;
  results: number;
  total: number;
}

function activityMix(events: readonly RunnerEvent[]): ActivityMix {
  let tools = 0;
  let files = 0;
  let commands = 0;
  let results = 0;
  for (const e of events) {
    if (e.type === "tool.use") tools++;
    else if (e.type === "file.edit") files++;
    else if (e.type === "command.run") commands++;
    else if (e.type === "run.result") results++;
  }
  return { tools, files, commands, results, total: tools + files + commands + results };
}

const MIX_SEGMENTS: ReadonlyArray<{
  key: "tools" | "files" | "commands" | "results";
  label: string;
  color: string;
}> = [
  { key: "tools", label: "Tools", color: colors.accent },
  { key: "files", label: "Files", color: colors.success },
  { key: "commands", label: "Cmds", color: colors.warning },
  { key: "results", label: "Runs", color: colors.textDim },
];

/* -------------------------------------------------------------------------- */
/*  Formatting                                                                */
/* -------------------------------------------------------------------------- */

/** Best-effort human-readable message from a thrown value. */
function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Compact "tokens consumed" label (shown instead of a dollar cost). */
function formatTokens(n?: number): string {
  if (n === undefined || !Number.isFinite(n) || n < 0) return "—";
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(2)}M`;
}

// (dollar-cost formatting removed — the dashboard now reports tokens consumed.)

function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(s < 10 ? 1 : 0)}s`;
  const m = Math.floor(s / 60);
  const rem = Math.round(s % 60);
  return `${m}m ${rem}s`;
}

function formatTime(ts: string): string {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "";
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

function shortId(id?: string): string {
  if (!id) return "—";
  return id.length > 10 ? `${id.slice(0, 10)}…` : id;
}

function basename(p: string): string {
  const parts = p.split(/[\\/]/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : p;
}

function truncate(s: string, n: number): string {
  const t = s.trim().replace(/\s+/g, " ");
  return t.length <= n ? t : `${t.slice(0, n - 1)}…`;
}

function capitalize(s: string): string {
  return s.length > 0 ? s[0].toUpperCase() + s.slice(1) : s;
}

/* -------------------------------------------------------------------------- */
/*  Styles                                                                    */
/* -------------------------------------------------------------------------- */

const styles = StyleSheet.create({
  content: {
    padding: theme.space(3),
    gap: theme.space(3),
    paddingBottom: theme.space(8),
  },
  header: {
    gap: theme.space(0.5),
  },
  title: {
    color: colors.text,
    fontSize: theme.font.sizes.xxl,
    fontWeight: theme.font.weights.bold,
  },
  /* status card */
  statusMain: {
    flex: 1,
    paddingRight: theme.space(2),
  },
  statusText: {
    flex: 1,
    gap: theme.space(0.5),
  },
  statusLabel: {
    fontSize: theme.font.sizes.lg,
    fontWeight: theme.font.weights.semibold,
  },
  /* app server card */
  flexOne: {
    flex: 1,
  },
  appTitle: {
    color: colors.text,
    fontSize: theme.font.sizes.md,
    fontWeight: theme.font.weights.semibold,
  },
  appCommand: {
    marginTop: theme.space(2),
  },
  appError: {
    marginTop: theme.space(2),
    color: colors.danger,
    fontSize: theme.font.sizes.sm,
  },
  appButtons: {
    marginTop: theme.space(3),
  },
  statusSide: {
    alignItems: "flex-end",
    gap: theme.space(1.5),
  },
  updatedAt: {
    textAlign: "right",
  },
  /* latest run card */
  runBody: {
    marginTop: theme.space(2),
    gap: theme.space(3),
  },
  runGlyph: {
    fontSize: theme.font.sizes.xxl,
    fontWeight: theme.font.weights.bold,
  },
  runHeadText: {
    flex: 1,
    gap: theme.space(0.5),
  },
  runSubtype: {
    color: colors.text,
    fontSize: theme.font.sizes.lg,
    fontWeight: theme.font.weights.semibold,
    textTransform: "capitalize",
  },
  runDivider: {
    marginVertical: theme.space(0.5),
  },
  runResult: {
    marginTop: theme.space(1),
  },
  miniStat: {
    flex: 1,
    gap: theme.space(0.5),
  },
  miniStatValue: {
    color: colors.text,
    fontSize: theme.font.sizes.lg,
    fontWeight: theme.font.weights.semibold,
  },
  /* stat tiles */
  grid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: theme.space(2),
  },
  tile: {
    flexGrow: 1,
    flexBasis: "46%",
    minWidth: 140,
    gap: theme.space(1),
  },
  tileValue: {
    color: colors.text,
    fontSize: theme.font.sizes.xl,
    fontWeight: theme.font.weights.bold,
  },
  tileValueMono: {
    fontSize: theme.font.sizes.lg,
  },
  /* activity mix bar */
  bar: {
    flexDirection: "row",
    height: 10,
    marginTop: theme.space(2.5),
    borderRadius: theme.radius.pill,
    overflow: "hidden",
    backgroundColor: colors.surfaceAlt,
  },
  legend: {
    marginTop: theme.space(2.5),
  },
  legendDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  /* recent activity */
  activityList: {
    marginTop: theme.space(2),
    gap: theme.space(2),
  },
  activityRow: {
    gap: theme.space(2),
  },
  activityChip: {
    flexShrink: 1,
  },
  activityTime: {
    fontVariant: ["tabular-nums"],
  },
  emptyLine: {
    marginTop: theme.space(2),
  },
  footnote: {
    marginTop: theme.space(1),
    lineHeight: 18,
  },
  backBtn: {
    marginTop: theme.space(1),
  },
});

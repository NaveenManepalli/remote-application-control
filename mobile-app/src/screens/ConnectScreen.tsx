/**
 * ConnectScreen — the onboarding / connect gate (initial route when not yet
 * connected).
 *
 * Points the app at a Control Relay and authenticates. The user supplies a relay
 * base URL plus EITHER a pre-minted client token (paste) OR an admin token (from
 * which the store mints a client token via `POST /admin/client-tokens`). Pressing
 * Connect calls `store.connect(...)`, which health-checks, persists the
 * connection, and loads the project list; on success we `navigation.replace`
 * onto Projects. Connection status and any failure are surfaced inline.
 *
 * Built only from the shared UI kit + theme tokens; runs on native (Expo Go) and
 * web (react-native-web).
 */

import { useState, type JSX } from "react";
import { Modal, Platform, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { CameraView, useCameraPermissions } from "expo-camera";
import {
  AppButton,
  AppTextInput,
  Caption,
  Card,
  KeyboardAvoider,
  Row,
  Screen,
} from "../components/ui";
import type { ConnectScreenProps } from "../navigation";
import { parsePairing } from "../relay/pairing";
import { signInWithGoogleNative } from "../relay/googleNative";
import { RelayError } from "../relay/client";
import { useAppStore, useConn } from "../state/store";
import { theme } from "../theme";

const { colors, font } = theme;

const DEFAULT_BASE_URL = "http://127.0.0.1:4700";

/* -------------------------------------------------------------------------- */
/*  Auth-mode segmented control                                               */
/* -------------------------------------------------------------------------- */

type AuthMode = "client" | "admin";

const AUTH_MODES: ReadonlyArray<{ value: AuthMode; label: string }> = [
  { value: "client", label: "Client token" },
  { value: "admin", label: "Admin token" },
];

interface SegmentedProps {
  value: AuthMode;
  onChange: (mode: AuthMode) => void;
}

/** A two-option pill selector for the token strategy. */
function Segmented({ value, onChange }: SegmentedProps): JSX.Element {
  return (
    <View style={styles.segment}>
      {AUTH_MODES.map((opt) => {
        const active = opt.value === value;
        return (
          <Pressable
            key={opt.value}
            accessibilityRole="button"
            accessibilityState={{ selected: active }}
            onPress={() => onChange(opt.value)}
            style={[styles.segmentItem, active && styles.segmentItemActive]}
          >
            <Text style={[styles.segmentText, active && styles.segmentTextActive]}>
              {opt.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

/* -------------------------------------------------------------------------- */
/*  Secret field (labelled token input with a reveal toggle)                  */
/* -------------------------------------------------------------------------- */

interface SecretFieldProps {
  label: string;
  value: string;
  onChangeText: (text: string) => void;
  placeholder?: string;
}

/** A masked token input with a Show/Hide toggle in its label row. */
function SecretField({ label, value, onChangeText, placeholder }: SecretFieldProps): JSX.Element {
  const [revealed, setRevealed] = useState(false);
  return (
    <View style={styles.field}>
      <Row justify="space-between">
        <Caption>{label}</Caption>
        <Pressable
          accessibilityRole="button"
          hitSlop={8}
          onPress={() => setRevealed((v) => !v)}
        >
          <Caption style={styles.reveal}>{revealed ? "Hide" : "Show"}</Caption>
        </Pressable>
      </Row>
      <AppTextInput
        value={value}
        onChangeText={onChangeText}
        placeholder={placeholder}
        secureTextEntry={!revealed}
        autoCapitalize="none"
        autoCorrect={false}
        autoComplete="off"
        textContentType="password"
      />
    </View>
  );
}

/* -------------------------------------------------------------------------- */
/*  Connection status line                                                    */
/* -------------------------------------------------------------------------- */

interface StatusLineProps {
  status: ReturnType<typeof useConn>["status"];
}

/** A dot + label reflecting the live connection status (hidden when idle). */
function StatusLine({ status }: StatusLineProps): JSX.Element | null {
  if (status === "disconnected") return null;
  const meta =
    status === "connecting"
      ? { label: "Contacting relay…", color: colors.accent }
      : status === "connected"
        ? { label: "Connected", color: colors.success }
        : { label: "Connection failed", color: colors.danger };
  return (
    <Row gap={theme.space(2)} justify="center">
      <View style={[styles.dot, { backgroundColor: meta.color }]} />
      <Text style={[styles.statusLabel, { color: meta.color }]}>{meta.label}</Text>
    </Row>
  );
}

/* -------------------------------------------------------------------------- */
/*  Screen                                                                    */
/* -------------------------------------------------------------------------- */

export default function ConnectScreen({ navigation }: ConnectScreenProps): JSX.Element {
  const conn = useConn();
  const connect = useAppStore((s) => s.connect);
  const signInWithGoogle = useAppStore((s) => s.signInWithGoogle);
  const submitPairingCode = useAppStore((s) => s.submitPairingCode);
  const cancelPairing = useAppStore((s) => s.cancelPairing);

  const [baseUrl, setBaseUrl] = useState(conn.baseUrl || DEFAULT_BASE_URL);
  const [authMode, setAuthMode] = useState<AuthMode>("client");
  const [clientToken, setClientToken] = useState("");
  const [adminToken, setAdminToken] = useState("");
  const [label, setLabel] = useState("");
  const [submitting, setSubmitting] = useState(false);

  // QR pairing (native only — the camera scans the desktop extension's QR).
  const canScan = Platform.OS !== "web";
  const [permission, requestPermission] = useCameraPermissions();
  const [scanning, setScanning] = useState(false);
  const [scanned, setScanned] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);

  // 2FA device-pairing code entry (shown after Google matches, when the relay requires it).
  const [pairingVisible, setPairingVisible] = useState(false);
  const [pairingInput, setPairingInput] = useState("");
  const [pairingError, setPairingError] = useState<string | null>(null);
  const [pairingSubmitting, setPairingSubmitting] = useState(false);
  // The manual URL+token form is hidden by default on the phone (Google/QR are the
  // primary paths); on web (no camera/native sign-in) it's the only way, so show it.
  const [showManual, setShowManual] = useState(!canScan);

  const busy = submitting || conn.status === "connecting";
  const secret = authMode === "client" ? clientToken : adminToken;
  const canConnect = baseUrl.trim().length > 0 && secret.trim().length > 0 && !busy;

  const onConnect = async (): Promise<void> => {
    if (!canConnect) return;
    setSubmitting(true);
    try {
      await connect({
        baseUrl: baseUrl.trim(),
        token: authMode === "client" ? clientToken.trim() : undefined,
        adminToken: authMode === "admin" ? adminToken.trim() : undefined,
        label: authMode === "admin" ? label.trim() || undefined : undefined,
      });
      navigation.replace("Projects");
    } catch {
      // The failure is surfaced via `conn.status` / `conn.error` below.
    } finally {
      setSubmitting(false);
    }
  };

  /** Fill the form from a scanned pairing code and connect immediately. */
  const pairAndConnect = async (url: string, token: string): Promise<void> => {
    setBaseUrl(url);
    setAuthMode("admin");
    setAdminToken(token);
    setSubmitting(true);
    try {
      await connect({ baseUrl: url.trim(), adminToken: token.trim(), label: "My phone (QR)" });
      navigation.replace("Projects");
    } catch {
      // surfaced via conn.status / conn.error
    } finally {
      setSubmitting(false);
    }
  };

  const openScanner = async (): Promise<void> => {
    setScanError(null);
    if (!permission?.granted) {
      const res = await requestPermission();
      if (!res.granted) {
        setScanError("Camera permission is needed to scan the pairing QR.");
        return;
      }
    }
    setScanned(false);
    setScanning(true);
  };

  const onGoogleSignIn = async (): Promise<void> => {
    // No URL needed: sign in with Google, then the finder maps your account → your
    // machine's current relay URL, and we connect. Zero fields. If the relay requires
    // the 2FA device code, we prompt for it (the code is shown on your computer).
    setScanError(null);
    setSubmitting(true);
    try {
      const idToken = await signInWithGoogleNative();
      const result = await signInWithGoogle(idToken);
      if (result === "needsPairingCode") {
        setPairingInput("");
        setPairingError(null);
        setPairingVisible(true);
        return; // the pairing modal completes the connect
      }
      navigation.replace("Projects");
    } catch (err) {
      setScanError((err as Error)?.message ?? "Google sign-in failed.");
    } finally {
      setSubmitting(false);
    }
  };

  const onSubmitPairing = async (): Promise<void> => {
    const code = pairingInput.trim();
    if (code.length === 0) return;
    setPairingSubmitting(true);
    setPairingError(null);
    try {
      await submitPairingCode(code);
      setPairingVisible(false);
      navigation.replace("Projects");
    } catch (err) {
      const msg =
        err instanceof RelayError && err.code === "pairing_invalid"
          ? "That code is wrong or expired — check the code on your computer and try again."
          : (err as Error)?.message ?? "Could not verify the code.";
      setPairingError(msg);
    } finally {
      setPairingSubmitting(false);
    }
  };

  const onCancelPairing = (): void => {
    cancelPairing();
    setPairingVisible(false);
    setPairingInput("");
    setPairingError(null);
  };

  const onBarcodeScanned = (result: { data: string }): void => {
    if (scanned) return; // debounce: the camera fires continuously
    const parsed = parsePairing(result.data);
    if (!parsed) {
      setScanError("That isn't a Remote App Control pairing QR. Use the QR in the VS Code Connect panel.");
      return; // keep the camera open so they can try the right code
    }
    setScanned(true);
    setScanning(false);
    setScanError(null);
    void pairAndConnect(parsed.url, parsed.token);
  };

  return (
    <Screen>
      <KeyboardAvoider>
        <ScrollView
          contentContainerStyle={styles.content}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
        >
          <View style={styles.column}>
            {/* Brand header */}
            <View style={styles.header}>
              <View style={styles.logo}>
                <Text style={styles.logoGlyph}>{"›_"}</Text>
              </View>
              <Text style={styles.brand}>Remote Application Control</Text>
              <Caption tone="dim" style={styles.tagline}>
                Drive your coding agents from anywhere.
              </Caption>
            </View>

            {/* Connect form */}
            <Card style={styles.card}>
              {canScan ? (
                <View style={styles.field}>
                  <AppButton
                    title="Sign in with Google"
                    onPress={onGoogleSignIn}
                    loading={busy}
                  />
                  <AppButton title="Scan pairing QR" variant="ghost" leftGlyph="▣" onPress={openScanner} />
                  <Caption tone="faint" style={styles.pairHint}>
                    Sign in with Google (same account as your computer) and it finds your
                    machine automatically — no URL to type. Or scan the VS Code QR.
                  </Caption>
                  {scanError && !scanning ? (
                    <Caption tone="default" style={styles.scanErrorText}>
                      {scanError}
                    </Caption>
                  ) : null}
                  <Pressable
                    accessibilityRole="button"
                    hitSlop={8}
                    onPress={() => setShowManual((v) => !v)}
                    style={styles.manualToggle}
                  >
                    <Caption tone="dim">{showManual ? "Hide manual connect" : "Manual connect (advanced)"}</Caption>
                  </Pressable>
                </View>
              ) : null}

              {showManual ? (
                <>
                  <View style={styles.field}>
                    <AppTextInput
                      label="Relay base URL"
                      value={baseUrl}
                      onChangeText={setBaseUrl}
                      placeholder={DEFAULT_BASE_URL}
                      autoCapitalize="none"
                      autoCorrect={false}
                      autoComplete="off"
                      keyboardType="url"
                      inputMode="url"
                    />
                    <Caption tone="faint" style={styles.hint}>
                      from a phone use your computer&apos;s LAN IP, e.g.
                      http://192.168.x.x:4700, not 127.0.0.1
                    </Caption>
                  </View>

                  <View style={styles.field}>
                    <Caption>Authenticate with</Caption>
                    <Segmented value={authMode} onChange={setAuthMode} />
                  </View>

                  {authMode === "client" ? (
                    <SecretField
                      label="Client token"
                      value={clientToken}
                      onChangeText={setClientToken}
                      placeholder="paste your client token"
                    />
                  ) : (
                    <>
                      <SecretField
                        label="Admin token"
                        value={adminToken}
                        onChangeText={setAdminToken}
                        placeholder="paste your admin token"
                      />
                      <AppTextInput
                        label="Token label (optional)"
                        value={label}
                        onChangeText={setLabel}
                        placeholder="e.g. My phone"
                        autoCapitalize="none"
                        autoCorrect={false}
                        autoComplete="off"
                      />
                      <Caption tone="faint" style={styles.hint}>
                        A client token is minted from your admin token and stored on
                        this device — the admin token itself is never saved.
                      </Caption>
                    </>
                  )}

                  <AppButton
                    title="Connect"
                    onPress={onConnect}
                    loading={busy}
                    disabled={!canConnect}
                  />
                </>
              ) : null}

              <StatusLine status={conn.status} />

              {conn.status === "error" && conn.error ? (
                <View style={styles.errorBox}>
                  <Text style={styles.errorTitle}>Could not connect</Text>
                  <Caption tone="dim">{conn.error}</Caption>
                </View>
              ) : null}
            </Card>
          </View>
        </ScrollView>
      </KeyboardAvoider>

      <Modal
        visible={scanning}
        animationType="slide"
        onRequestClose={() => setScanning(false)}
      >
        <View style={styles.scannerRoot}>
          {canScan ? (
            <CameraView
              style={StyleSheet.absoluteFill}
              facing="back"
              barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
              onBarcodeScanned={onBarcodeScanned}
            />
          ) : null}
          <View style={styles.scannerOverlay}>
            <Text style={styles.scannerTitle}>Scan the pairing QR</Text>
            <Text style={styles.scannerHint}>
              Point at the QR in the VS Code “Connect” panel
            </Text>
            <View style={styles.scannerFrame} />
            {scanError ? <Text style={styles.scannerError}>{scanError}</Text> : null}
            <AppButton title="Cancel" variant="ghost" onPress={() => setScanning(false)} />
          </View>
        </View>
      </Modal>

      {/* 2FA device pairing code — the second factor after Google matches. */}
      <Modal
        visible={pairingVisible}
        animationType="slide"
        transparent
        onRequestClose={onCancelPairing}
      >
        <View style={styles.pairingBackdrop}>
          <Card style={styles.pairingCard}>
            <Text style={styles.pairingTitle}>Enter the code from your computer</Text>
            <Caption tone="dim" style={styles.pairingSub}>
              For security, one more step: type the 6-digit code shown in the VS Code
              “Connect” panel on your computer. It changes after each connect.
            </Caption>
            <AppTextInput
              label="6-digit code"
              value={pairingInput}
              onChangeText={(t) => setPairingInput(t.replace(/\D/g, "").slice(0, 6))}
              placeholder="••••••"
              keyboardType="number-pad"
              inputMode="numeric"
              autoFocus
              maxLength={6}
              style={styles.pairingInput}
            />
            {pairingError ? (
              <Caption tone="default" style={styles.scanErrorText}>
                {pairingError}
              </Caption>
            ) : null}
            <AppButton
              title="Verify & connect"
              onPress={onSubmitPairing}
              loading={pairingSubmitting}
              disabled={pairingInput.trim().length < 6 || pairingSubmitting}
            />
            <AppButton title="Cancel" variant="ghost" onPress={onCancelPairing} />
          </Card>
        </View>
      </Modal>
    </Screen>
  );
}

/* -------------------------------------------------------------------------- */
/*  Styles                                                                     */
/* -------------------------------------------------------------------------- */

const styles = StyleSheet.create({
  content: {
    flexGrow: 1,
    justifyContent: "center",
    padding: theme.space(5),
  },
  column: {
    width: "100%",
    maxWidth: 440,
    alignSelf: "center",
    gap: theme.space(6),
  },
  header: {
    alignItems: "center",
    gap: theme.space(3),
  },
  logo: {
    width: 60,
    height: 60,
    borderRadius: theme.radius.lg,
    backgroundColor: colors.accent,
    alignItems: "center",
    justifyContent: "center",
  },
  logoGlyph: {
    color: colors.accentText,
    fontSize: font.sizes.xl,
    fontWeight: font.weights.bold,
  },
  brand: {
    color: colors.text,
    fontSize: font.sizes.xxl,
    fontWeight: font.weights.bold,
    textAlign: "center",
  },
  tagline: {
    textAlign: "center",
    maxWidth: 300,
  },
  card: {
    gap: theme.space(4),
  },
  field: {
    gap: theme.space(2),
  },
  hint: {
    marginTop: theme.space(0.5),
  },
  manualToggle: {
    alignSelf: "center",
    marginTop: theme.space(1),
    paddingVertical: theme.space(1),
  },
  pairHint: {
    marginTop: theme.space(1),
    textAlign: "center",
  },
  scanErrorText: {
    color: colors.danger,
    marginTop: theme.space(1),
    textAlign: "center",
  },
  pairingBackdrop: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: theme.space(5),
    backgroundColor: "rgba(0,0,0,0.6)",
  },
  pairingCard: {
    width: "100%",
    maxWidth: 400,
    gap: theme.space(4),
  },
  pairingTitle: {
    color: colors.text,
    fontSize: font.sizes.xl,
    fontWeight: font.weights.bold,
  },
  pairingSub: {
    marginTop: theme.space(0.5),
  },
  pairingInput: {
    fontSize: font.sizes.xxl,
    letterSpacing: 8,
    textAlign: "center",
  },
  reveal: {
    color: colors.accent,
    fontWeight: font.weights.medium,
  },
  scannerRoot: {
    flex: 1,
    backgroundColor: "#000",
  },
  scannerOverlay: {
    position: "absolute",
    left: 0,
    right: 0,
    top: 0,
    bottom: 0,
    alignItems: "center",
    justifyContent: "center",
    gap: theme.space(4),
    padding: theme.space(6),
    backgroundColor: "rgba(0,0,0,0.35)",
  },
  scannerTitle: {
    color: "#fff",
    fontSize: font.sizes.xl,
    fontWeight: font.weights.bold,
    textAlign: "center",
  },
  scannerHint: {
    color: "#e6e6e6",
    fontSize: font.sizes.md,
    textAlign: "center",
  },
  scannerFrame: {
    width: 240,
    height: 240,
    borderRadius: theme.radius.lg,
    borderWidth: 3,
    borderColor: colors.accent,
    backgroundColor: "transparent",
  },
  scannerError: {
    color: colors.danger,
    fontSize: font.sizes.sm,
    textAlign: "center",
    maxWidth: 320,
  },
  segment: {
    flexDirection: "row",
    gap: theme.space(1),
    padding: theme.space(1),
    borderRadius: theme.radius.md,
    backgroundColor: colors.surfaceAlt,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
  },
  segmentItem: {
    flex: 1,
    minHeight: 40,
    borderRadius: theme.radius.sm,
    alignItems: "center",
    justifyContent: "center",
  },
  segmentItemActive: {
    backgroundColor: colors.accent,
  },
  segmentText: {
    color: colors.textDim,
    fontSize: font.sizes.sm,
    fontWeight: font.weights.semibold,
  },
  segmentTextActive: {
    color: colors.accentText,
  },
  dot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  statusLabel: {
    fontSize: font.sizes.sm,
    fontWeight: font.weights.medium,
  },
  errorBox: {
    gap: theme.space(1),
    padding: theme.space(3),
    borderRadius: theme.radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.danger,
    backgroundColor: colors.surface,
  },
  errorTitle: {
    color: colors.danger,
    fontSize: font.sizes.sm,
    fontWeight: font.weights.semibold,
  },
});

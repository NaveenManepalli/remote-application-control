/**
 * ui.tsx — reusable, themed React Native primitives.
 *
 * All functional, hooks-only, and built from `react-native` core components so
 * they run on BOTH native (Expo Go) and web (react-native-web). Colours,
 * spacing, radii, and type all come from the shared {@link theme}.
 */

import type { JSX, ReactNode } from "react";
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
  type StyleProp,
  type TextInputProps,
  type TextStyle,
  type ViewStyle,
} from "react-native";
import { SafeAreaView, type Edge } from "react-native-safe-area-context";
import type { RunState } from "../relay/protocol";
import { statusColor, theme } from "../theme";

const { colors, radius, font } = theme;

/* -------------------------------------------------------------------------- */
/*  Screen                                                                    */
/* -------------------------------------------------------------------------- */

export interface ScreenProps {
  children: ReactNode;
  style?: StyleProp<ViewStyle>;
  edges?: readonly Edge[];
}

/** Full-bleed background + safe-area padding wrapper. */
export function Screen({ children, style, edges }: ScreenProps): JSX.Element {
  return (
    <SafeAreaView style={[styles.screen, style]} edges={edges ?? ["top", "bottom", "left", "right"]}>
      {children}
    </SafeAreaView>
  );
}

/* -------------------------------------------------------------------------- */
/*  Row                                                                       */
/* -------------------------------------------------------------------------- */

export interface RowProps {
  children: ReactNode;
  gap?: number;
  align?: ViewStyle["alignItems"];
  justify?: ViewStyle["justifyContent"];
  wrap?: boolean;
  style?: StyleProp<ViewStyle>;
}

/** A horizontal flex container. */
export function Row({ children, gap, align, justify, wrap, style }: RowProps): JSX.Element {
  return (
    <View
      style={[
        styles.row,
        {
          gap: gap ?? theme.space(2),
          alignItems: align ?? "center",
          justifyContent: justify ?? "flex-start",
          flexWrap: wrap ? "wrap" : "nowrap",
        },
        style,
      ]}
    >
      {children}
    </View>
  );
}

/* -------------------------------------------------------------------------- */
/*  Card                                                                      */
/* -------------------------------------------------------------------------- */

export interface CardProps {
  children: ReactNode;
  style?: StyleProp<ViewStyle>;
  onPress?: () => void;
  onLongPress?: () => void;
  padded?: boolean;
}

/** A surface panel; becomes pressable when `onPress` is provided. */
export function Card({ children, style, onPress, onLongPress, padded = true }: CardProps): JSX.Element {
  const content = [styles.card, padded && styles.cardPadded, style];
  if (onPress || onLongPress) {
    return (
      <Pressable
        onPress={onPress}
        onLongPress={onLongPress}
        style={({ pressed }) => [...content, pressed && styles.pressed]}
      >
        {children}
      </Pressable>
    );
  }
  return <View style={content}>{children}</View>;
}

/* -------------------------------------------------------------------------- */
/*  AppButton                                                                 */
/* -------------------------------------------------------------------------- */

export type AppButtonVariant = "primary" | "ghost" | "danger";

export interface AppButtonProps {
  title: string;
  onPress?: () => void;
  variant?: AppButtonVariant;
  loading?: boolean;
  disabled?: boolean;
  leftGlyph?: string;
  style?: StyleProp<ViewStyle>;
  textStyle?: StyleProp<TextStyle>;
}

/** The primary action button, in three visual weights. */
export function AppButton({
  title,
  onPress,
  variant = "primary",
  loading = false,
  disabled = false,
  leftGlyph,
  style,
  textStyle,
}: AppButtonProps): JSX.Element {
  const isDisabled = disabled || loading;
  const tone = BUTTON_TONES[variant];
  return (
    <Pressable
      accessibilityRole="button"
      disabled={isDisabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.button,
        { backgroundColor: tone.bg, borderColor: tone.border },
        pressed && !isDisabled && styles.pressed,
        isDisabled && styles.buttonDisabled,
        style,
      ]}
    >
      {loading ? (
        <ActivityIndicator color={tone.fg} size="small" />
      ) : (
        <Text style={[styles.buttonText, { color: tone.fg }, textStyle]}>
          {leftGlyph ? `${leftGlyph}  ${title}` : title}
        </Text>
      )}
    </Pressable>
  );
}

const BUTTON_TONES: Record<AppButtonVariant, { bg: string; fg: string; border: string }> = {
  primary: { bg: colors.accent, fg: colors.accentText, border: colors.accent },
  ghost: { bg: "transparent", fg: colors.text, border: colors.border },
  danger: { bg: "transparent", fg: colors.danger, border: colors.danger },
};

/* -------------------------------------------------------------------------- */
/*  AppTextInput                                                              */
/* -------------------------------------------------------------------------- */

export interface AppTextInputProps extends TextInputProps {
  label?: string;
  containerStyle?: StyleProp<ViewStyle>;
}

/** A labelled text field. */
export function AppTextInput({
  label,
  containerStyle,
  style,
  ...rest
}: AppTextInputProps): JSX.Element {
  return (
    <View style={[styles.field, containerStyle]}>
      {label ? <Caption style={styles.fieldLabel}>{label}</Caption> : null}
      <TextInput
        placeholderTextColor={colors.textFaint}
        style={[styles.input, style]}
        {...rest}
      />
    </View>
  );
}

/* -------------------------------------------------------------------------- */
/*  StatusDot                                                                 */
/* -------------------------------------------------------------------------- */

export interface StatusDotProps {
  state: RunState;
  online?: boolean;
  size?: number;
}

/** A run-state coloured dot, optionally ringed to show the runner is online. */
export function StatusDot({ state, online, size = 10 }: StatusDotProps): JSX.Element {
  const ring = size + 6;
  return (
    <View
      style={{
        width: ring,
        height: ring,
        borderRadius: ring / 2,
        alignItems: "center",
        justifyContent: "center",
        borderWidth: 1.5,
        borderColor: online ? colors.online : "transparent",
      }}
    >
      <View
        style={{
          width: size,
          height: size,
          borderRadius: size / 2,
          backgroundColor: statusColor(state),
        }}
      />
    </View>
  );
}

/* -------------------------------------------------------------------------- */
/*  Avatar                                                                    */
/* -------------------------------------------------------------------------- */

export interface AvatarProps {
  name: string;
  size?: number;
  style?: StyleProp<ViewStyle>;
}

const AVATAR_TONES = ["#4f7fff", "#8b5cf6", "#ec4899", "#14b8a6", "#f59e0b", "#22c55e"];

/** A circular initials avatar with a deterministic colour per name. */
export function Avatar({ name, size = 44, style }: AvatarProps): JSX.Element {
  const initials = initialsFrom(name);
  const bg = AVATAR_TONES[hashString(name) % AVATAR_TONES.length];
  return (
    <View
      style={[
        {
          width: size,
          height: size,
          borderRadius: size / 2,
          backgroundColor: bg,
          alignItems: "center",
          justifyContent: "center",
        },
        style,
      ]}
    >
      <Text
        style={{
          color: colors.accentText,
          fontSize: size * 0.4,
          fontWeight: font.weights.semibold,
        }}
      >
        {initials}
      </Text>
    </View>
  );
}

function initialsFrom(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}

function hashString(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) {
    h = (h << 5) - h + s.charCodeAt(i);
    h |= 0;
  }
  return Math.abs(h);
}

/* -------------------------------------------------------------------------- */
/*  Badge                                                                     */
/* -------------------------------------------------------------------------- */

export interface BadgeProps {
  count: number;
  style?: StyleProp<ViewStyle>;
}

/** An unread-count pill; renders nothing when `count <= 0`. */
export function Badge({ count, style }: BadgeProps): JSX.Element | null {
  if (count <= 0) return null;
  return (
    <View style={[styles.badge, style]}>
      <Text style={styles.badgeText}>{count > 99 ? "99+" : String(count)}</Text>
    </View>
  );
}

/* -------------------------------------------------------------------------- */
/*  Chip                                                                      */
/* -------------------------------------------------------------------------- */

export type ChipTone = "default" | "accent" | "success" | "warning" | "danger";

export interface ChipProps {
  text: string;
  glyph?: string;
  tone?: ChipTone;
  style?: StyleProp<ViewStyle>;
}

const CHIP_TONES: Record<ChipTone, string> = {
  default: colors.textDim,
  accent: colors.accent,
  success: colors.success,
  warning: colors.warning,
  danger: colors.danger,
};

/** A compact activity item — an icon glyph plus a line of text. */
export function Chip({ text, glyph, tone = "default", style }: ChipProps): JSX.Element {
  const color = CHIP_TONES[tone];
  return (
    <View style={[styles.chip, style]}>
      {glyph ? <Text style={[styles.chipGlyph, { color }]}>{glyph}</Text> : null}
      <Text style={[styles.chipText, { color }]} numberOfLines={1}>
        {text}
      </Text>
    </View>
  );
}

/* -------------------------------------------------------------------------- */
/*  Caption                                                                   */
/* -------------------------------------------------------------------------- */

export interface CaptionProps {
  children: ReactNode;
  tone?: "dim" | "faint" | "default";
  style?: StyleProp<TextStyle>;
  numberOfLines?: number;
}

/** Small, secondary text. */
export function Caption({ children, tone = "dim", style, numberOfLines }: CaptionProps): JSX.Element {
  const color =
    tone === "faint" ? colors.textFaint : tone === "default" ? colors.text : colors.textDim;
  return (
    <Text numberOfLines={numberOfLines} style={[styles.caption, { color }, style]}>
      {children}
    </Text>
  );
}

/* -------------------------------------------------------------------------- */
/*  Divider                                                                   */
/* -------------------------------------------------------------------------- */

export interface DividerProps {
  inset?: number;
  style?: StyleProp<ViewStyle>;
}

/** A hairline separator. */
export function Divider({ inset, style }: DividerProps): JSX.Element {
  return <View style={[styles.divider, inset ? { marginHorizontal: inset } : null, style]} />;
}

/* -------------------------------------------------------------------------- */
/*  EmptyState                                                                */
/* -------------------------------------------------------------------------- */

export interface EmptyStateProps {
  title: string;
  subtitle?: string;
  glyph?: string;
  action?: ReactNode;
  style?: StyleProp<ViewStyle>;
}

/** A centered empty / zero-data placeholder. */
export function EmptyState({ title, subtitle, glyph, action, style }: EmptyStateProps): JSX.Element {
  return (
    <View style={[styles.empty, style]}>
      {glyph ? <Text style={styles.emptyGlyph}>{glyph}</Text> : null}
      <Text style={styles.emptyTitle}>{title}</Text>
      {subtitle ? (
        <Caption tone="faint" style={styles.emptySubtitle}>
          {subtitle}
        </Caption>
      ) : null}
      {action ? <View style={styles.emptyAction}>{action}</View> : null}
    </View>
  );
}

/* -------------------------------------------------------------------------- */
/*  KeyboardAvoider                                                           */
/* -------------------------------------------------------------------------- */

export interface KeyboardAvoiderProps {
  children: ReactNode;
  style?: StyleProp<ViewStyle>;
  offset?: number;
}

/** Wraps content in a platform-appropriate keyboard-avoiding container. */
export function KeyboardAvoider({ children, style, offset }: KeyboardAvoiderProps): JSX.Element {
  return (
    <KeyboardAvoidingView
      style={[styles.flex, style]}
      behavior={Platform.OS === "ios" ? "padding" : undefined}
      keyboardVerticalOffset={offset}
    >
      {children}
    </KeyboardAvoidingView>
  );
}

/* -------------------------------------------------------------------------- */
/*  Styles                                                                    */
/* -------------------------------------------------------------------------- */

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    backgroundColor: colors.bg,
  },
  flex: {
    flex: 1,
  },
  row: {
    flexDirection: "row",
  },
  pressed: {
    opacity: 0.7,
  },
  card: {
    backgroundColor: colors.surface,
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
  },
  cardPadded: {
    padding: theme.space(4),
  },
  button: {
    minHeight: 48,
    paddingHorizontal: theme.space(5),
    borderRadius: radius.md,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
  },
  buttonDisabled: {
    opacity: 0.45,
  },
  buttonText: {
    fontSize: font.sizes.md,
    fontWeight: font.weights.semibold,
  },
  field: {
    gap: theme.space(1.5),
  },
  fieldLabel: {
    marginLeft: theme.space(0.5),
  },
  input: {
    minHeight: 48,
    paddingHorizontal: theme.space(3.5),
    paddingVertical: theme.space(3),
    backgroundColor: colors.surfaceAlt,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.border,
    color: colors.text,
    fontSize: font.sizes.md,
  },
  badge: {
    minWidth: 20,
    height: 20,
    paddingHorizontal: theme.space(1.5),
    borderRadius: radius.pill,
    backgroundColor: colors.accent,
    alignItems: "center",
    justifyContent: "center",
  },
  badgeText: {
    color: colors.accentText,
    fontSize: font.sizes.xs,
    fontWeight: font.weights.bold,
  },
  chip: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.space(1.5),
    paddingHorizontal: theme.space(2),
    paddingVertical: theme.space(1),
    borderRadius: radius.sm,
    backgroundColor: colors.surfaceAlt,
    alignSelf: "flex-start",
    maxWidth: "100%",
  },
  chipGlyph: {
    fontSize: font.sizes.sm,
  },
  chipText: {
    fontSize: font.sizes.sm,
    fontWeight: font.weights.medium,
    flexShrink: 1,
  },
  caption: {
    fontSize: font.sizes.sm,
  },
  divider: {
    height: StyleSheet.hairlineWidth,
    backgroundColor: colors.border,
  },
  empty: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: theme.space(6),
    gap: theme.space(2),
  },
  emptyGlyph: {
    fontSize: 44,
    marginBottom: theme.space(1),
  },
  emptyTitle: {
    color: colors.text,
    fontSize: font.sizes.lg,
    fontWeight: font.weights.semibold,
    textAlign: "center",
  },
  emptySubtitle: {
    textAlign: "center",
    maxWidth: 320,
  },
  emptyAction: {
    marginTop: theme.space(3),
  },
});

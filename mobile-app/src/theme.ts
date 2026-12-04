/**
 * theme.ts — the app's dark-first design system.
 *
 * A single signature accent (#4f7fff) on a near-black background (#0b0d12),
 * matching the product identity used across the other surfaces. Screens must
 * import these tokens rather than hard-coding colours.
 */

import type { TextStyle } from "react-native";
import type { RunState } from "./relay/protocol";

/* -------------------------------------------------------------------------- */
/*  Colours                                                                   */
/* -------------------------------------------------------------------------- */

const colors = {
  /** App background — near black. */
  bg: "#0b0d12",
  /** Card / raised surface. */
  surface: "#12151d",
  /** Higher elevation: inputs, chips, secondary fills. */
  surfaceAlt: "#1a1f2b",
  /** Hairline borders / dividers. */
  border: "#252b39",
  /** Primary text. */
  text: "#eef1f6",
  /** Secondary text. */
  textDim: "#9aa4b4",
  /** Tertiary / disabled text. */
  textFaint: "#5b6472",
  /** Signature accent. */
  accent: "#4f7fff",
  /** Text/icon colour on top of the accent. */
  accentText: "#ffffff",
  /** Positive / success (tests green, done). */
  success: "#34d399",
  /** Caution / needs-approval. */
  warning: "#fbbf24",
  /** Destructive / error. */
  danger: "#f87171",
  /** Online presence indicator. */
  online: "#34d399",
  /** Idle presence indicator. */
  idle: "#5b6472",
} as const;

export type ThemeColors = typeof colors;
export type ThemeColorName = keyof ThemeColors;

/* -------------------------------------------------------------------------- */
/*  Spacing (4pt scale)                                                       */
/* -------------------------------------------------------------------------- */

/** Multiply the 4pt base: `space(2)` → 8, `space(3)` → 12. */
const space = (n: number): number => n * 4;

/* -------------------------------------------------------------------------- */
/*  Radii                                                                     */
/* -------------------------------------------------------------------------- */

const radius = {
  sm: 6,
  md: 10,
  lg: 16,
  pill: 999,
} as const;

/* -------------------------------------------------------------------------- */
/*  Typography                                                                */
/* -------------------------------------------------------------------------- */

const sizes = {
  xs: 11,
  sm: 13,
  md: 15,
  lg: 18,
  xl: 22,
  xxl: 28,
} as const;

const weights = {
  regular: "400",
  medium: "500",
  semibold: "600",
  bold: "700",
} as const satisfies Record<string, TextStyle["fontWeight"]>;

const font = { sizes, weights } as const;

/* -------------------------------------------------------------------------- */
/*  The theme                                                                 */
/* -------------------------------------------------------------------------- */

export const theme = {
  colors,
  space,
  radius,
  font,
} as const;

export type Theme = typeof theme;

/* -------------------------------------------------------------------------- */
/*  Status helpers                                                            */
/* -------------------------------------------------------------------------- */

/** The dot / accent colour for a coarse run state. */
export function statusColor(state: RunState): string {
  switch (state) {
    case "running":
      return colors.accent;
    case "needs-approval":
      return colors.warning;
    case "idle":
    default:
      return colors.idle;
  }
}

/** A short human label for a coarse run state. */
export function statusLabel(state: RunState): string {
  switch (state) {
    case "running":
      return "Working…";
    case "needs-approval":
      return "Needs approval";
    case "idle":
    default:
      return "Idle";
  }
}

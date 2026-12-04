# %%PROJECT_NAME%% — Design System

> The source of truth for the web app's look & feel — the landing page **and** every
> in-app view/portal. Brand source: **%%BRAND_SOURCE%%**. The tokens below are mirrored
> in `%%CSS_TOKENS_PATH%%`; keep this document authoritative and edit both together.
> Scaffolded %%SCAFFOLD_DATE%% · source ref `%%SOURCE_REF%%`.
>
> **Aesthetic (default, not a mandate):** dark-first, high-contrast, driven by a single
> accent. This is a starting point — a project may invert it (see §3).

## 1. Color tokens

Two tokens are contract-managed and resolve from the project's brand: the base
background (`%%COLOR_BG%%`) and the accent (`%%ACCENT_COLOR%%`). The remaining rows are
**neutral placeholders** — derive them around the two managed tokens and review before
shipping.

| CSS variable | Value | Use |
|--------------|-------|-----|
| `--color-bg` | `%%COLOR_BG%%` | Page background (base surface, dark-first default) |
| `--color-surface` | `#12161f` | Cards / raised panels *(placeholder — derive from bg)* |
| `--color-surface-2` | `#1a1f2b` | Higher elevation / hover *(placeholder)* |
| `--color-border` | `#232936` | Borders / hairline dividers *(placeholder)* |
| `--color-text` | `#e6e8ee` | Primary text (near-white) *(placeholder)* |
| `--color-muted` | `#9aa1b2` | Secondary / muted text *(placeholder)* |
| **`--color-accent`** | **`%%ACCENT_COLOR%%`** | **Signature accent — CTAs, highlights, active nav, focus rings** |
| `--color-success` | `#1f9d55` | Success / positive state *(placeholder)* |
| `--color-warning` | `#c98a00` | Warning / attention state *(placeholder)* |
| `--color-danger` | `#d64545` | Error / destructive state *(placeholder)* |

Supporting: keep a full neutral scale (e.g. a 100–950 gray ramp) plus status colors for
success/warning/danger. **On-accent text:** pick a foreground that meets contrast against
`%%ACCENT_COLOR%%` (dark text on a light/bright accent, light text on a dark accent).

## 2. Typography

| Role | CSS variable | Value |
|------|--------------|-------|
| Sans (UI + body) | `--font-sans` | `%%FONT_SANS%%` |
| Mono (labels, code, eyebrows) | `--font-mono` | `%%FONT_MONO%%` |

- **Eyebrow / label pattern:** mono, uppercase, letter-spaced, muted or accent color —
  gives an "infrastructure / developer-grade" feel.
- **Headlines:** large, tight tracking, weight 500–700.
- **Optional web font:** import URL `%%FONT_IMPORT_URL%%` (empty = system-font fallback,
  fully offline — no external fetch). If set, wire it in `%%CSS_TOKENS_PATH%%` and keep the
  `--font-*` tokens above pointing at the loaded families.

## 3. Aesthetic rules

- **Dark-first by default.** Base background `%%COLOR_BG%%`; content on subtly raised
  surfaces with hairline borders over heavy shadows.
- **Accent as energy.** Use `%%ACCENT_COLOR%%` sparingly but boldly — primary CTA, one
  highlighted word in a headline, active nav, focus rings.
- High contrast, generous whitespace, rounded corners (e.g. `rounded-xl`), subtle borders
  over drop shadows.
- **This is a CHOICE, not a mandate.** Dark-first + single-accent is the default; a project
  may go light-first, add a second accent, or shift the whole ramp. If you do, update the
  tokens in §1 **and** `%%CSS_TOKENS_PATH%%`, and keep this doc the source of truth.

## 4. Implementation — Tailwind `@theme` → utilities

Declare tokens once in `%%CSS_TOKENS_PATH%%`; Tailwind exposes them as utilities.

```css
/* %%CSS_TOKENS_PATH%% */
@theme {
  --color-bg: %%COLOR_BG%%;
  --color-surface: #12161f;   /* placeholder — adjust */
  --color-border: #232936;    /* placeholder */
  --color-text: #e6e8ee;      /* placeholder */
  --color-muted: #9aa1b2;     /* placeholder */
  --color-accent: %%ACCENT_COLOR%%;
  --font-sans: %%FONT_SANS%%;
  --font-mono: %%FONT_MONO%%;
}
```

| `@theme` token | Generated utility classes |
|----------------|---------------------------|
| `--color-bg` | `bg-bg` |
| `--color-surface` | `bg-surface` |
| `--color-border` | `border-border` |
| `--color-text` | `text-text` |
| `--color-muted` | `text-muted` |
| `--color-accent` | `bg-accent`, `text-accent`, `ring-accent` |
| `--font-sans` | `font-sans` |
| `--font-mono` | `font-mono` |

- Root/body element: `class="bg-bg text-text font-sans antialiased"`.
- Frontend source lives under `%%FRONTEND_DIR%%/`; the token file is `%%CSS_TOKENS_PATH%%`.
- Load fonts via your framework's font pipeline and reference the loaded families from the
  `--font-sans` / `--font-mono` tokens above.

## 5. Brand copy

- **Product / project name:** %%PROJECT_NAME%%
- **Tagline:** %%PROJECT_TAGLINE%%
- **Brand source:** `%%BRAND_SOURCE%%` — records how the tokens above were obtained:
  - `extract` — reverse-engineered from an existing live site's compiled CSS/JS `@theme`
    (record the source URL and extraction date).
  - `design-new` — authored fresh for this project (record the rationale/decision).

Keep confirmed product names, taglines, and section names here so copy stays consistent
across surfaces. Seed with real values as they are confirmed.

%%#if WITH_DEMO%%
> **Illustrative example (demo seed — replace with real brand copy):**
> - Modules: `ModuleOne · ModuleTwo · ModuleThree`
> - Lines: *"Build. Ship. Iterate."*
> - Sections present: hero, features, roadmap, contribute.
%%/if%%

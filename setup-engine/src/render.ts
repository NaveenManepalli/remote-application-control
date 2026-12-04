// Setup Engine — the template render engine.
//
// A tiny, dependency-free engine for the `%%TOKEN%%` dialect frozen in
// ../TOKENS.md. It turns a resolved `Context` into rendered file *bodies* and
// file *paths*, and ships the stray-token guard the CLI uses to abort whenever a
// token was left unresolved.
//
// ---------------------------------------------------------------------------
// Grammar (delimiters are always `%%…%%`, never `{{…}}` — see TOKENS.md §1)
// ---------------------------------------------------------------------------
//   • Scalar / interpolation    %%TOKEN%%                    → String(scope[TOKEN])
//   • Loop                      %%#each LIST%% … %%/each%%
//   • Conditional (positive)    %%#if FLAG%% … %%/if%%
//   • Conditional (negative)    %%#unless FLAG%% … %%/unless%%
//
// Loops and conditionals may nest arbitrarily and in any combination — this is
// what the recursive-descent parser below buys us; a flat regex pass cannot pair
// nested `%%#each%%`/`%%/each%%` correctly.
//
// Inside a `%%#each LIST%%` body the *current element's own fields* become tokens
// that SHADOW the outer context (scalars from the parent scope remain visible),
// plus three loop helpers: `%%@index%%` (0-based), `%%@first%%` and `%%@last%%`.
// This engine is intentionally generic: it exposes whatever keys the element
// object carries. The resolver (context.ts) is responsible for shaping each
// array element so its keys are the field-token names listed in TOKENS.md §4
// (e.g. a LAYERS element must expose `LAYER_ID`, `LAYER_DIR`, … ). Keeping the
// vocabulary out of the engine is what lets it stay small and reusable.
//
// ---------------------------------------------------------------------------
// Pipeline — a textbook three-stage compiler
// ---------------------------------------------------------------------------
//   1. tokenize() — split the source into a flat list of text / tag tokens.
//   2. parse()    — recursive-descent build of a nested node tree.
//   3. evaluate() — walk the tree against a scope chain, emitting the output.
//
// Unknown scalar tokens are deliberately left *verbatim* in the output (a
// misspelled `%%FOO%%` stays as `%%FOO%%`) rather than blanked out, so that
// findStrayTokens() can detect them afterwards and the CLI can abort cleanly —
// nothing is silently dropped.

import type { Context } from "./types.js";

// ===========================================================================
// Public error type
// ===========================================================================

/**
 * Thrown for STRUCTURAL template errors: unbalanced or mismatched blocks, or a
 * `%%#each%%` over a name that is missing or is not an array. These are authoring
 * bugs, so the engine fails loud rather than emit half-rendered output. Unresolved
 * *scalar* tokens are NOT errors here — they survive into the output for the
 * stray-token guard to catch.
 */
export class RenderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RenderError";
  }
}

// ===========================================================================
// Internal model
// ===========================================================================

/**
 * A lookup scope: a flat bag of token → value. The root scope is the `Context`
 * itself; every `%%#each%%` iteration pushes a child scope holding the current
 * element's fields plus the `@index`/`@first`/`@last` helpers.
 */
type Scope = Record<string, unknown>;

/**
 * Sentinel returned by `resolve()` when a name is absent from the entire scope
 * chain — kept distinct from a value that is legitimately `undefined`/`null` so
 * that `%%@index%%` === `0` and `%%@first%%` === `false` still resolve.
 */
const MISSING: unique symbol = Symbol("missing-token");

/** The three block keywords, used to pair an opener with its `%%/…%%` closer. */
type BlockKind = "each" | "if" | "unless";

/** Flat lexical tokens produced by {@link tokenize}. `raw` is the exact source
 *  slice (`%%…%%`) so passthrough / diagnostics can reproduce it faithfully. */
type Token =
  | { kind: "text"; value: string }
  | { kind: "interp"; name: string; raw: string }
  | { kind: "openEach"; list: string; raw: string }
  | { kind: "openIf"; flag: string; raw: string }
  | { kind: "openUnless"; flag: string; raw: string }
  | { kind: "close"; block: BlockKind; raw: string };

/** Nested AST produced by {@link parse} and consumed by {@link evaluate}. */
type TemplateNode =
  | { kind: "text"; text: string }
  | { kind: "interp"; name: string }
  | { kind: "each"; list: string; body: TemplateNode[]; raw: string }
  | { kind: "cond"; flag: string; negate: boolean; body: TemplateNode[] };

// Head-of-tag classifiers. NOTE: these regexes match a SINGLE, already-delimited
// tag's inner text only — they never attempt to parse the nested block structure
// (the recursive-descent parser does that). That keeps the "no fragile regex for
// the grammar" contract while still reading each tag cheaply.
const OPEN_TAG_RE = /^#(each|if|unless)\s+([\s\S]+)$/;
const CLOSE_TAG_RE = /^\/(each|if|unless)$/;

// ===========================================================================
// Stage 1 — tokenizer
// ===========================================================================

/**
 * Split `input` into a flat token stream. Scans for `%%` pairs via indexOf: text
 * between/around pairs becomes `text` tokens, and the content of each pair is
 * classified into a tag token. A dangling `%%` with no partner is treated as
 * literal text so malformed input degrades gracefully instead of throwing.
 */
function tokenize(input: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < input.length) {
    const open = input.indexOf("%%", i);
    if (open === -1) {
      // No further delimiters: the remainder is plain text.
      tokens.push({ kind: "text", value: input.slice(i) });
      break;
    }
    if (open > i) tokens.push({ kind: "text", value: input.slice(i, open) });
    const close = input.indexOf("%%", open + 2);
    if (close === -1) {
      // Unterminated `%%…` — emit the rest verbatim (it will trip the guard).
      tokens.push({ kind: "text", value: input.slice(open) });
      break;
    }
    tokens.push(classifyTag(input.slice(open + 2, close)));
    i = close + 2;
  }
  return tokens;
}

/** Turn the text between a `%%…%%` pair into the appropriate tag token. */
function classifyTag(innerRaw: string): Token {
  const raw = `%%${innerRaw}%%`;
  const inner = innerRaw.trim();

  const open = OPEN_TAG_RE.exec(inner);
  if (open) {
    const arg = open[2].trim();
    switch (open[1]) {
      case "each":
        return { kind: "openEach", list: arg, raw };
      case "if":
        return { kind: "openIf", flag: arg, raw };
      default:
        return { kind: "openUnless", flag: arg, raw };
    }
  }

  const close = CLOSE_TAG_RE.exec(inner);
  if (close) return { kind: "close", block: close[1] as BlockKind, raw };

  // Anything else is a scalar interpolation (including malformed heads like a
  // bare `#if` with no flag, which will fail to resolve and trip the guard).
  return { kind: "interp", name: inner, raw };
}

// ===========================================================================
// Stage 2 — recursive-descent parser
// ===========================================================================

/**
 * Build the nested {@link TemplateNode} tree from the token stream. Each block
 * opener recurses into `parseBody`, which returns when it consumes the matching
 * closer — throwing {@link RenderError} on an unclosed, mismatched or stray
 * closing tag.
 */
function parse(tokens: Token[]): TemplateNode[] {
  let pos = 0;

  function parseBody(closer: BlockKind | null, openRaw: string): TemplateNode[] {
    const nodes: TemplateNode[] = [];
    for (;;) {
      if (pos >= tokens.length) {
        if (closer !== null) {
          throw new RenderError(
            `Unclosed %%#${closer}%% block (opened at "${openRaw}") — missing %%/${closer}%%.`,
          );
        }
        return nodes;
      }

      const t = tokens[pos];

      if (t.kind === "close") {
        if (closer === null) {
          throw new RenderError(`Stray ${t.raw} with no matching %%#${t.block}%%.`);
        }
        if (t.block !== closer) {
          throw new RenderError(
            `Mismatched block: expected %%/${closer}%% but found ${t.raw}.`,
          );
        }
        pos++; // consume the matching closer
        return nodes;
      }

      switch (t.kind) {
        case "text":
          nodes.push({ kind: "text", text: t.value });
          pos++;
          break;
        case "interp":
          nodes.push({ kind: "interp", name: t.name });
          pos++;
          break;
        case "openEach": {
          pos++; // consume the opener
          const body = parseBody("each", t.raw);
          nodes.push({ kind: "each", list: t.list, body, raw: t.raw });
          break;
        }
        case "openIf": {
          pos++;
          const body = parseBody("if", t.raw);
          nodes.push({ kind: "cond", flag: t.flag, negate: false, body });
          break;
        }
        case "openUnless": {
          pos++;
          const body = parseBody("unless", t.raw);
          nodes.push({ kind: "cond", flag: t.flag, negate: true, body });
          break;
        }
      }
    }
  }

  return parseBody(null, "");
}

// ===========================================================================
// Stage 3 — evaluator
// ===========================================================================

/**
 * Resolve `name` against the scope chain, innermost first, so element fields and
 * loop helpers shadow the outer context. Uses `hasOwnProperty` (not truthiness)
 * so falsy values like `0`/`false`/`""` resolve correctly; returns {@link MISSING}
 * only when the name exists in no scope.
 */
function resolve(scopes: Scope[], name: string): unknown {
  for (let i = scopes.length - 1; i >= 0; i--) {
    const s = scopes[i];
    if (Object.prototype.hasOwnProperty.call(s, name)) return s[name];
  }
  return MISSING;
}

/** Human-readable type label for `%%#each%%` error messages. */
function describe(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  return typeof v;
}

/** Walk the AST against the current scope chain, accumulating rendered text. */
function evaluate(nodes: TemplateNode[], scopes: Scope[]): string {
  let out = "";

  for (const node of nodes) {
    switch (node.kind) {
      case "text":
        out += node.text;
        break;

      case "interp": {
        const v = resolve(scopes, node.name);
        // Unknown token → re-emit normalized delimiters so findStrayTokens() can
        // flag it; known token → String() per the scalar contract.
        out += v === MISSING ? `%%${node.name}%%` : String(v);
        break;
      }

      case "cond": {
        const v = resolve(scopes, node.flag);
        // Missing flag reads as false — a conditional tolerates absence.
        const truthy = v !== MISSING && Boolean(v);
        // `negate` flips the sense for %%#unless%%.
        if (truthy !== node.negate) out += evaluate(node.body, scopes);
        break;
      }

      case "each": {
        const list = resolve(scopes, node.list);
        // A loop REQUIRES an iterable — a missing/non-array target is a structural
        // bug we surface immediately rather than silently emitting nothing.
        if (list === MISSING) {
          throw new RenderError(`%%#each ${node.list}%% — no "${node.list}" in context.`);
        }
        if (!Array.isArray(list)) {
          throw new RenderError(
            `%%#each ${node.list}%% expects an array but "${node.list}" is ${describe(list)}.`,
          );
        }

        const last = list.length - 1;
        for (let idx = 0; idx < list.length; idx++) {
          const el: unknown = list[idx];
          const frame: Scope = {};
          // The element's own fields shadow the outer context inside the body.
          if (el !== null && typeof el === "object") {
            Object.assign(frame, el as Record<string, unknown>);
          }
          // Loop helpers (namespaced with `@`, so the guard never mistakes them
          // for stray vocabulary tokens even if a template forgets to use one).
          frame["@index"] = idx;
          frame["@first"] = idx === 0;
          frame["@last"] = idx === last;

          scopes.push(frame);
          out += evaluate(node.body, scopes);
          scopes.pop();
        }
        break;
      }
    }
  }

  return out;
}

// ===========================================================================
// Public API
// ===========================================================================

/**
 * Render a template body against a resolved `Context`, expanding nested
 * `%%#each%%` / `%%#if%%` / `%%#unless%%` blocks and scalar `%%TOKEN%%`
 * interpolations.
 *
 * Unresolved scalar tokens are left in place as `%%TOKEN%%` for the caller to
 * catch with {@link findStrayTokens}. Structural problems (unbalanced blocks, a
 * non-array `%%#each%%` target) throw {@link RenderError}.
 */
export function render(template: string, ctx: Context): string {
  // Context has no string index signature; treat it as a flat scope internally.
  const root = ctx as unknown as Scope;
  const ast = parse(tokenize(template));
  return evaluate(ast, [root]);
}

/**
 * Expand SCALAR filename tokens in an output `path`. Paths never contain block
 * constructs, so this performs interpolation only: known tokens are substituted,
 * unknown ones are left verbatim, and any stray block tag is passed through
 * untouched — all so the stray-token guard has the final say.
 *
 * For per-layer file fan-out (a path containing `LAYER_*` tokens), the caller
 * merges the layer's field tokens into the context — e.g.
 * `renderPath(path, { ...ctx, ...layerFields })` — so those keys resolve here.
 */
export function renderPath(path: string, ctx: Context): string {
  const bag: Scope[] = [ctx as unknown as Scope];
  let out = "";
  for (const t of tokenize(path)) {
    if (t.kind === "text") {
      out += t.value;
    } else if (t.kind === "interp") {
      const v = resolve(bag, t.name);
      out += v === MISSING ? `%%${t.name}%%` : String(v);
    } else {
      // Block tags are meaningless in a path — reproduce them verbatim so the
      // guard reports them rather than silently altering the structure.
      out += t.raw;
    }
  }
  return out;
}

/**
 * Return every residual `%%…%%` token still present in `s` after rendering,
 * matching `/%%[A-Z0-9_#\/][^%]*%%/g`. A non-empty result means an
 * unresolved/misspelled token or an unpopulated context value: the CLI's abort
 * guard treats any hit as fatal and writes nothing to disk (TOKENS.md §1).
 * Results are de-duplicated in first-seen order for tidy diagnostics.
 */
export function findStrayTokens(s: string): string[] {
  const re = /%%[A-Z0-9_#\/][^%]*%%/g;
  const seen = new Set<string>();
  for (const m of s.matchAll(re)) seen.add(m[0]);
  return [...seen];
}

/**
 * Escape a value for safe injection into `innerHTML` (e.g. dashboard cells built
 * from context strings). Escapes `& < > " '` — apply this at the injection site;
 * `render()` itself performs raw substitution and does not auto-escape.
 */
export function htmlEscape(value: unknown): string {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

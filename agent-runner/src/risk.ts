/**
 * risk.ts — the SAFE-BY-DEFAULT risk gate for the Agent Runner's "auto" mode.
 *
 * The product goal: building an app from a phone shouldn't mean approving 100+
 * routine file writes and commands. So in "auto" mode the runner AUTO-APPROVES
 * ordinary work (reads, writes inside the project, `npm install`, `mkdir`, tests,
 * git status/commit, …) and only asks the human about the genuinely DANGEROUS or
 * IRREVERSIBLE operations — deletes, discarding git work, privilege escalation,
 * disk / process control, network fetch/exfil, publishing code, and writes that
 * reach OUTSIDE the project directory or at sensitive files.
 *
 * Tool classes:
 *   - Bash              → asked iff the command matches a danger pattern.
 *   - Write/Edit/…      → asked iff the target path escapes the project or is sensitive.
 *   - known read-only   → always safe (Read/Glob/Grep/LS/WebSearch/TodoWrite/…).
 *   - EVERYTHING ELSE   → asked (default-deny): unknown built-ins AND all `mcp__*`
 *                          tools (a DB/GitHub/HTTP MCP call could be destructive),
 *                          WebFetch, Task, etc. — the classifier can't vouch for them.
 *
 * This is a best-effort ACCIDENT GUARD for a TRUSTED single operator driving their
 * own agent — NOT a hardened sandbox against adversarially-crafted shell. It cannot
 * see inside interpreter one-liners it doesn't pattern-match, and path checks are
 * LEXICAL (a symlink inside the tree pointing out is not resolved). When unsure it
 * errs toward asking. Pure + synchronous ⇒ trivially unit-testable.
 */

import { resolve, relative, isAbsolute } from "node:path";

/**
 * Bash command patterns that ALWAYS route to a human, even in auto mode. Kept
 * targeted so ordinary build commands stay silent.
 */
const RISKY_BASH: readonly RegExp[] = [
  // --- deletes / destructive filesystem ---
  /\brm\s+\S/i, //                      any rm <arg> — deletes are irreversible
  /\brmdir\b/i,
  /\b(?:del|erase)\s+\S/i, //           cmd delete
  /\bremove-item\b/i, //                PowerShell delete
  /\brd\s+\/s/i, //                     Windows recursive dir remove
  /\btruncate\b/i, //                   truncate -s 0 <file>
  /\bfind\b[^\n]*-delete\b/i, //        find … -delete
  /-exec\s+(?:rm|unlink)\b/i, //        find … -exec rm
  /\brmtree\b|\brmsync\b|\bunlink(?:sync)?\b|os\.remove\b/i, // python/node inline deletes
  // --- discarding version-controlled work (irreversible) ---
  /\bgit\s+checkout\s+(?:\.|--|-f\b)/i, // git checkout . / -- <file> / -f
  /\bgit\s+restore\b/i, //              git restore (discards working tree)
  /\bgit\s+reset\s+--hard\b|\bgit\s+clean\s+-\S*f/i,
  // --- privilege / permissions ---
  /\b(?:sudo|doas)\b|\bsu\s/i,
  /\bchmod\b|\bchown\b|\bchgrp\b/i,
  // --- disk / system control ---
  /\bdd\s+\S|\bmkfs\S*|\bfdisk\b|\bformat\s+[a-z]:/i, // format <drive:> (not the npm script)
  /\b(?:shutdown|reboot|halt|poweroff)\b/i,
  /\b(?:killall|pkill)\b|\btaskkill\b|\bkill\s+-9\b/i,
  // --- network fetch (supply-chain) + exfiltration ---
  /\b(?:curl|wget)\b|invoke-webrequest|\biwr\b/i,
  /\b(?:scp|sftp|rsync|telnet)\b|\bn(?:c|etcat)\b|\bssh\s+\S/i, // remote copy / exec / exfil
  // --- publishing code / packages ---
  /\bgit\s+push\b/i,
  /\b(?:npm|yarn|pnpm)\s+publish\b|\btwine\b/i,
  // --- fork bomb, raw device writes ---
  /:\s*\(\s*\)\s*\{/,
  />\s*\/dev\/[sh]d|of=\/dev\/[sh]d/i,
];

/** File paths that are sensitive to write even inside the tree. */
const SENSITIVE_PATH =
  /(?:^|[\\/])\.(?:ssh|aws|gnupg)(?:[\\/]|$)|id_rsa|\.pem$/i;

/** Tool names whose primary path argument we range-check against the project. */
const PATH_TOOLS: Readonly<Record<string, string>> = {
  Write: "file_path",
  Edit: "file_path",
  MultiEdit: "file_path",
  NotebookEdit: "notebook_path",
};

/**
 * Known read-only / harmless built-ins that never need approval. Anything NOT in
 * this set, not Bash, and not a path-tool is treated as risky (default-deny) —
 * including every `mcp__*` tool and unrecognised built-ins.
 */
const SAFE_READONLY_TOOLS: ReadonlySet<string> = new Set([
  "Read",
  "Glob",
  "Grep",
  "LS",
  "WebSearch",
  "TodoWrite",
  "NotebookRead",
  "BashOutput",
]);

/**
 * Whether this tool call should ASK a human even in auto mode. `false` ⇒ safe to
 * auto-approve.
 */
export function isRiskyToolCall(
  toolName: string,
  input: Record<string, unknown>,
  cwd: string,
): boolean {
  if (toolName === "Bash") {
    const command = typeof input.command === "string" ? input.command : "";
    return RISKY_BASH.some((re) => re.test(command));
  }

  const pathKey = PATH_TOOLS[toolName];
  if (pathKey !== undefined) {
    const p = input[pathKey];
    if (typeof p !== "string" || p.length === 0) return false; // no path → let it run
    if (p.startsWith("~")) return true; // home-relative — outside the project tree
    return isOutsideCwd(p, cwd) || SENSITIVE_PATH.test(p);
  }

  // Read-only built-ins are safe; everything else (unknown built-ins, mcp__*,
  // WebFetch, Task, …) defaults to ASK — the gate can't vouch for it.
  return !SAFE_READONLY_TOOLS.has(toolName);
}

/**
 * True when `target` resolves OUTSIDE `cwd` (a parent-traversal or an absolute
 * path elsewhere / on another drive). LEXICAL — uses `path.relative`; it does not
 * resolve symlinks (documented limitation): a path within the tree yields a
 * relative string that neither starts with `..` nor is absolute.
 */
export function isOutsideCwd(target: string, cwd: string): boolean {
  const rel = relative(resolve(cwd), resolve(cwd, target));
  return (
    rel === ".." ||
    rel.startsWith(".." + "/") ||
    rel.startsWith(".." + "\\") ||
    isAbsolute(rel)
  );
}

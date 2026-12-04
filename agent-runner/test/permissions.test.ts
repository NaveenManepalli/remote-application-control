/**
 * permissions.test.ts — the PermissionRelay's decision → SDK PermissionResult
 * mapping, with emphasis on the `allow` arm's `updatedInput`.
 *
 * REGRESSION GUARD: the `claude` CLI's permission-control protocol validates the
 * canUseTool result with a Zod schema whose `allow` arm REQUIRES `updatedInput`.
 * An earlier version omitted the field when the client allowed without an
 * override, producing `ZodError: invalid_union` at the CLI and blocking EVERY
 * tool that needs approval (Bash, Write, …). The relay must therefore always
 * echo the original tool input back as `updatedInput` on a bare allow.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { PermissionRelay } from "../src/permissions.js";
import { isRiskyToolCall } from "../src/risk.js";

/** A minimal, fully-typed SDK `canUseTool` options object for tests. */
function opts(id: string) {
  return {
    signal: new AbortController().signal,
    toolUseID: `tu-${id}`,
    requestId: `creq-${id}`,
  };
}

test("bare allow echoes the ORIGINAL tool input back as updatedInput", async () => {
  const relay = new PermissionRelay({ generateId: () => "req-1" });
  const input = { command: "ls -la", timeout: 5000 };

  const pending = relay.canUseTool("Bash", input, opts("1"));
  // The phone allows without overriding the input.
  const settled = relay.resolve("req-1", { requestId: "req-1", behavior: "allow" });
  assert.equal(settled, true, "resolve() should match the pending request");

  const result = await pending;
  assert.deepEqual(
    result,
    { behavior: "allow", updatedInput: input },
    "allow must carry updatedInput (defaulting to the original input)",
  );
});

test("auto-approve gate: a SAFE call resolves allow instantly with NO permission event", async () => {
  const requests: string[] = [];
  const cwd = "/proj";
  const relay = new PermissionRelay({
    onRequest: (_id, toolName) => requests.push(toolName),
    // The exact wiring session.ts uses for "auto" mode.
    autoApprove: (name, input) => !isRiskyToolCall(name, input, cwd),
  });

  // A routine in-project write: the gate approves it — no human, no event.
  const result = await relay.canUseTool(
    "Write",
    { file_path: "src/app.ts", content: "x" },
    opts("safe"),
  );
  assert.deepEqual(result, {
    behavior: "allow",
    updatedInput: { file_path: "src/app.ts", content: "x" },
  });
  assert.equal(requests.length, 0, "no permission.request is emitted for a safe call");
  assert.equal(relay.pendingCount, 0, "nothing is left pending");
});

test("auto-approve gate: a RISKY call still prompts the human (falls through)", async () => {
  const requests: Array<{ id: string; tool: string }> = [];
  const cwd = "/proj";
  const relay = new PermissionRelay({
    generateId: () => "req-risky",
    onRequest: (id, toolName) => requests.push({ id, tool: toolName }),
    autoApprove: (name, input) => !isRiskyToolCall(name, input, cwd),
  });

  const pending = relay.canUseTool("Bash", { command: "rm -rf build" }, opts("risky"));
  // The gate did NOT auto-approve — it routed to the human.
  assert.equal(requests.length, 1, "a risky command emits exactly one permission.request");
  assert.equal(requests[0]!.tool, "Bash");
  assert.equal(relay.isPending("req-risky"), true, "it is parked awaiting a human decision");

  // The human answers → the SDK promise settles as usual.
  relay.resolve("req-risky", { requestId: "req-risky", behavior: "allow" });
  const result = await pending;
  assert.equal(result?.behavior, "allow");
});

test("allow with an explicit updatedInput override uses the override", async () => {
  const relay = new PermissionRelay({ generateId: () => "req-2" });
  const original = { command: "rm -rf /" };
  const override = { command: "rm -rf ./build" };

  const pending = relay.canUseTool("Bash", original, opts("2"));
  relay.resolve("req-2", {
    requestId: "req-2",
    behavior: "allow",
    updatedInput: override,
  });

  const result = await pending;
  assert.deepEqual(result, { behavior: "allow", updatedInput: override });
});

test("deny maps to { behavior:'deny', message } and defaults the message", async () => {
  const relay = new PermissionRelay({
    generateId: () => "req-3",
    defaultDenyMessage: "nope",
  });

  const pending = relay.canUseTool("Write", { path: "x" }, opts("3"));
  relay.resolve("req-3", { requestId: "req-3", behavior: "deny" });

  const result = await pending;
  assert.deepEqual(result, { behavior: "deny", message: "nope" });
});

test("onResolve fires with the terminal behavior; late/dup resolve is a no-op", async () => {
  const seen: Array<[string, string]> = [];
  const relay = new PermissionRelay({
    generateId: () => "req-4",
    onResolve: (id, behavior) => seen.push([id, behavior]),
  });

  const pending = relay.canUseTool("Bash", { command: "echo hi" }, opts("4"));
  assert.equal(relay.resolve("req-4", { requestId: "req-4", behavior: "allow" }), true);
  // A second decision for the same id must not settle again.
  assert.equal(relay.resolve("req-4", { requestId: "req-4", behavior: "deny" }), false);

  await pending;
  assert.deepEqual(seen, [["req-4", "allow"]]);
});

test("an unanswered prompt auto-denies after the timeout (the safety valve)", async () => {
  const relay = new PermissionRelay({
    generateId: () => "req-t",
    timeoutMs: 20,
    timeoutMessage: "timed out",
  });
  // Never answer — the deadline must resolve the promise as a deny.
  const pending = relay.canUseTool("Bash", { command: "sleep 1" }, opts("t"));
  // The relay's timeout timer is unref()'d (it must not keep the runner alive on
  // its own — in the server the HTTP socket does). This isolated test has no such
  // keep-alive, so hold a ref'd timer until the deny lands.
  const keepAlive = setTimeout(() => {}, 1000);
  try {
    const result = await pending;
    assert.deepEqual(result, { behavior: "deny", message: "timed out" });
    assert.equal(relay.isPending("req-t"), false, "the request is settled, not pending");
  } finally {
    clearTimeout(keepAlive);
  }
});

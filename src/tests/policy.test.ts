import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { NeedsConfirmationError, PolicyDeniedError } from "../core/errors.js";
import { DEFAULT_PERMISSIONS, Policy } from "../core/policy.js";

test("default policy allows observation and normal interaction", () => {
  const policy = new Policy(DEFAULT_PERMISSIONS);
  assert.equal(policy.evaluate({ action: "observe" }).effect, "allow");
  assert.equal(policy.evaluate({ action: "tap" }).effect, "allow");
  assert.equal(policy.evaluate({ action: "type", text: "hello" }).effect, "allow");
});

test("read_only mode refuses every mutation", () => {
  const policy = new Policy({ ...DEFAULT_PERMISSIONS, mode: "read_only" });
  assert.equal(policy.evaluate({ action: "observe" }).effect, "allow");
  assert.throws(() => policy.enforce({ action: "tap" }), PolicyDeniedError);
});

test("blocked apps are never opened", () => {
  const policy = new Policy(DEFAULT_PERMISSIONS);
  assert.throws(
    () => policy.enforce({ action: "launchApp", bundleId: "com.apple.Passbook" }),
    PolicyDeniedError,
  );
  assert.equal(policy.evaluate({ action: "launchApp", bundleId: "com.apple.mobilenotes" }).effect, "confirm");
});

test("typing something that looks like a secret needs confirmation", () => {
  const policy = new Policy(DEFAULT_PERMISSIONS);
  const decision = policy.evaluate({ action: "type", text: "my password is hunter2" });
  assert.equal(decision.effect, "confirm");
  if (decision.effect !== "confirm") return;

  assert.throws(
    () => policy.enforce({ action: "type", text: "my password is hunter2" }),
    NeedsConfirmationError,
  );
  // The token is bound to the exact text: another guarded string cannot reuse it.
  assert.throws(
    () => policy.enforce({ action: "type", text: "my password is swordfish", confirm: decision.token }),
    NeedsConfirmationError,
  );
  assert.doesNotThrow(() =>
    policy.enforce({ action: "type", text: "my password is hunter2", confirm: decision.token }),
  );
});

test("a one-time code is caught by the digit pattern", () => {
  const policy = new Policy(DEFAULT_PERMISSIONS);
  assert.equal(policy.evaluate({ action: "type", text: "123456" }).effect, "confirm");
});

test("the kill switch stops everything mutating", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "katoptron-policy-"));
  const policyFile = path.join(dir, "permissions.json");
  await writeFile(
    policyFile,
    JSON.stringify({
      ...DEFAULT_PERMISSIONS,
      killSwitchFile: "PAUSED",
    }),
    "utf8",
  );
  await writeFile(path.join(dir, "PAUSED"), "", "utf8");

  const policy = Policy.fromFile(policyFile);
  assert.equal(policy.paused(), true);
  assert.equal(policy.evaluate({ action: "tap" }).effect, "deny");
  assert.equal(policy.evaluate({ action: "observe" }).effect, "deny");
});

test("rateUsage counts the window without consuming it", () => {
  const policy = new Policy({ ...DEFAULT_PERMISSIONS, maxActionsPerMinute: 3 });
  assert.deepEqual(policy.rateUsage(), { used: 0, limit: 3 });
  policy.evaluate({ action: "tap" });
  policy.evaluate({ action: "tap" });
  assert.deepEqual(policy.rateUsage(), { used: 2, limit: 3 });
  assert.deepEqual(policy.rateUsage(), { used: 2, limit: 3 }, "reading twice must not consume a slot");
});

test("rate limit is a hard ceiling", () => {
  const policy = new Policy({ ...DEFAULT_PERMISSIONS, maxActionsPerMinute: 3 });
  assert.equal(policy.evaluate({ action: "tap" }).effect, "allow");
  assert.equal(policy.evaluate({ action: "tap" }).effect, "allow");
  assert.equal(policy.evaluate({ action: "tap" }).effect, "allow");
  assert.equal(policy.evaluate({ action: "tap" }).effect, "deny");
});

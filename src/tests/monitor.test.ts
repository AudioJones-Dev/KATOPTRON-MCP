import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DEFAULT_CONFIG, type KatoptronConfig, type LoadedConfig } from "../core/config.js";
import { PolicyDeniedError } from "../core/errors.js";
import type { RuntimeEvent } from "../core/events.js";
import { DEFAULT_PERMISSIONS, type PermissionMode } from "../core/policy.js";
import { KatoptronRuntime } from "../mcp/runtime.js";
import { startMonitor } from "../monitor/server.js";

async function makeRuntime(mode: PermissionMode = "act"): Promise<KatoptronRuntime> {
  const dir = await mkdtemp(path.join(tmpdir(), "katoptron-monitor-"));
  const policyFile = path.join(dir, "permissions.json");
  await writeFile(policyFile, JSON.stringify({ ...DEFAULT_PERMISSIONS, mode }), "utf8");

  const config: KatoptronConfig = {
    ...DEFAULT_CONFIG,
    backend: "mock",
    stateDir: path.join(dir, "state"),
    screenshotsDir: path.join(dir, "shots"),
    notesDir: path.join(dir, "notes"),
    flowsDir: path.join(dir, "flows"),
    auditFile: path.join(dir, "state", "audit.jsonl"),
    policyFile,
  };
  const loaded: LoadedConfig = { config, source: "<test>", rootDir: dir };
  return new KatoptronRuntime(loaded);
}

async function waitForFrame(port: number, timeoutMs = 5000): Promise<Response> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const response = await fetch(`http://127.0.0.1:${port}/frame.png`);
    if (response.status === 200) return response;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("no frame arrived within the timeout");
}

test("the monitor serves health, status and a live frame", async () => {
  const runtime = await makeRuntime();
  const monitor = await startMonitor(runtime, { port: 0, fps: 4, log: () => {} });
  try {
    const base = `http://127.0.0.1:${monitor.port}`;

    const health = (await (await fetch(`${base}/health`)).json()) as Record<string, unknown>;
    assert.equal(health["ok"], true);
    assert.equal(health["backend"], "mock");

    // Touching status marks a viewer present, which starts the capture loop.
    const status = (await (await fetch(`${base}/status.json`)).json()) as Record<string, unknown>;
    assert.equal(status["mode"], "act");
    assert.equal(status["paused"], false);

    const frame = await waitForFrame(monitor.port);
    assert.equal(frame.headers.get("content-type"), "image/png");
    const body = await frame.arrayBuffer();
    assert.ok(body.byteLength > 100, "the frame should be a real PNG, not an empty stub");

    const page = await (await fetch(`${base}/`)).text();
    assert.match(page, /katoptron/);
    assert.match(page, /multipart|\.mjpg/i);
  } finally {
    await monitor.close();
    await runtime.close();
  }
});

test("pause and resume require the token and flip the real kill switch", async () => {
  const runtime = await makeRuntime();
  const monitor = await startMonitor(runtime, { port: 0, fps: 1, log: () => {} });
  const base = `http://127.0.0.1:${monitor.port}`;
  try {
    assert.equal((await fetch(`${base}/pause`, { method: "POST" })).status, 403);
    assert.equal(runtime.policy.paused(), false, "an unauthorized pause must not touch the switch");

    const paused = await fetch(`${base}/pause`, {
      method: "POST",
      headers: { "x-katoptron-token": monitor.token },
    });
    assert.equal(paused.status, 200);
    assert.equal(runtime.policy.paused(), true);

    const resumed = await fetch(`${base}/resume`, {
      method: "POST",
      headers: { "x-katoptron-token": monitor.token },
    });
    assert.equal(resumed.status, 200);
    assert.equal(runtime.policy.paused(), false);
  } finally {
    await monitor.close();
    await runtime.close();
  }
});

test("a paused monitor makes the policy refuse the very next action", async () => {
  const runtime = await makeRuntime();
  const monitor = await startMonitor(runtime, { port: 0, fps: 1, log: () => {} });
  try {
    await fetch(`http://127.0.0.1:${monitor.port}/pause`, {
      method: "POST",
      headers: { "x-katoptron-token": monitor.token },
    });
    await assert.rejects(
      () => runtime.guard({ action: "tap", args: { x: 1, y: 1 } }, async () => undefined),
      PolicyDeniedError,
    );
  } finally {
    await monitor.close();
    await runtime.close();
  }
});

test("every guard call reaches the live event feed, with typed text hashed", async () => {
  const runtime = await makeRuntime("act");
  const seen: RuntimeEvent[] = [];
  const unsubscribe = runtime.events.subscribe((event) => seen.push(event));

  try {
    await runtime.guard({ action: "observe" }, async () => undefined);
    await runtime.guard({ action: "type", text: "hello world", args: { text: "hello world" } }, async () => undefined);

    assert.equal(seen.length, 2);
    assert.equal(seen[0]?.outcome, "ok");
    assert.equal(seen[1]?.action, "type");
    assert.equal(seen[1]?.text?.chars, 11);
    assert.ok(seen[1]?.text?.sha256, "the feed keeps a digest");

    const serialized = JSON.stringify(seen);
    assert.equal(serialized.includes("hello world"), false, "typed text must never appear in the live feed");

    // A refused action is visible too: the monitor is also a failure log.
    const denied = await makeRuntime("read_only");
    await assert.rejects(
      () => denied.guard({ action: "tap" }, async () => undefined),
      PolicyDeniedError,
    );
    assert.equal(denied.events.recent()[0]?.outcome, "denied");
    assert.equal(denied.events.recent()[0]?.error?.code, "policy_denied");
    await denied.close();
  } finally {
    unsubscribe();
    await runtime.close();
  }
});

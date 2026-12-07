import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DEFAULT_CONFIG, loadConfig } from "../core/config.js";

test("a config file written with a UTF-8 BOM still loads", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "katoptron-config-"));
  // PowerShell 5.1 `Set-Content -Encoding utf8` and Notepad both emit this.
  const body = `\uFEFF${JSON.stringify({ ...DEFAULT_CONFIG, stateDir: ".state", monitor: { ...DEFAULT_CONFIG.monitor, enabled: true } })}`;
  await writeFile(path.join(dir, "katoptron.config.json"), body, "utf8");

  const previous = process.env["KATOPTRON_CONFIG"];
  delete process.env["KATOPTRON_CONFIG"];
  try {
    const loaded = await loadConfig(dir);
    assert.equal(loaded.config.stateDir, path.join(dir, ".state"));
    assert.equal(loaded.config.monitor.enabled, true);
  } finally {
    if (previous !== undefined) process.env["KATOPTRON_CONFIG"] = previous;
  }
});

test("monitor settings default to off and loopback", () => {
  assert.equal(DEFAULT_CONFIG.monitor.enabled, false);
  assert.equal(DEFAULT_CONFIG.monitor.host, "127.0.0.1");
  assert.ok(DEFAULT_CONFIG.monitor.fps > 0);
});

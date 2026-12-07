import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { VERSION } from "../core/version.js";

test("the shipped version is the version the server and CLI report", async () => {
  const raw = await readFile(new URL("../../package.json", import.meta.url), "utf8");
  const pkg = JSON.parse(raw) as { version: string; bin: Record<string, string> };
  assert.equal(pkg.version, VERSION);
  assert.equal(pkg.bin["katoptron"], "dist/cli/main.js");
});

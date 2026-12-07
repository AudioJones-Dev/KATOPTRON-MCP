import { existsSync } from "node:fs";
import type { KatoptronConfig } from "../core/config.js";
import { createBackend } from "../core/registry.js";
import { BACKEND_NAMES } from "../core/types.js";
import { stripBom } from "../core/text.js";

interface Check {
  name: string;
  ok: boolean;
  detail: string;
  hints: string[];
}

export async function doctor(
  config: KatoptronConfig,
  configSource: string,
  json: boolean,
): Promise<number> {
  const checks: Check[] = [];

  const nodeMajor = Number(process.versions.node.split(".")[0] ?? 0);
  checks.push({
    name: "node",
    ok: nodeMajor >= 20,
    detail: `v${process.versions.node} on ${process.platform}`,
    hints:
      nodeMajor >= 20
        ? []
        : ["katoptron needs Node.js 20 or newer: https://nodejs.org"],
  });

  checks.push({
    name: "config",
    ok: true,
    detail: configSource,
    hints: [],
  });

  checks.push({
    name: "permissions",
    ok: existsSync(config.policyFile),
    detail: existsSync(config.policyFile)
      ? `${config.policyFile} (mode ${JSON.parse(stripBom(await import("node:fs/promises").then((fs) => fs.readFile(config.policyFile, "utf8")))).mode ?? "act"})`
      : `${config.policyFile} missing, so built-in defaults apply`,
    hints: existsSync(config.policyFile)
      ? []
      : ["Run `katoptron init` to write a starter permissions.json you can edit."],
  });

  checks.push({
    name: "monitor",
    ok: true,
    detail: config.monitor.enabled
      ? `http://${config.monitor.host}:${config.monitor.port}/ (starts with serve)`
      : "off (opt-in)",
    hints: config.monitor.enabled
      ? []
      : ["Live screen: `katoptron serve --monitor`, or `katoptron monitor` on its own."],
  });

  for (const name of BACKEND_NAMES) {
    if (name === "mock") {
      checks.push({
        name: `backend:${name}`,
        ok: true,
        detail: "built-in (always available, for demos and tests)",
        hints: [],
      });
      continue;
    }
    try {
      const probe = await createBackend(name, config).probe();
      checks.push({
        name: `backend:${name}`,
        ok: probe.available,
        detail: probe.detail,
        hints: probe.hints,
      });
    } catch (error) {
      checks.push({
        name: `backend:${name}`,
        ok: false,
        detail: error instanceof Error ? error.message : String(error),
        hints: [],
      });
    }
  }

  const selected = config.backend;
  const relevant =
    selected === "auto"
      ? checks.filter((check) => check.name === "backend:ios-usb" || check.name === "backend:vibeview")
      : checks.filter((check) => check.name === `backend:${selected}`);
  const usable = relevant.some((check) => check.ok);

  if (json) {
    process.stdout.write(
      `${JSON.stringify(
        { usable, selected, configSource, checks },
        null,
        2,
      )}\n`,
    );
    return usable ? 0 : 1;
  }

  const lines: string[] = ["katoptron doctor", ""];
  for (const check of checks) {
    lines.push(`${check.ok ? "  ✔" : "  ✖"} ${check.name.padEnd(18)} ${check.detail}`);
    for (const hint of check.hints) lines.push(`      → ${hint}`);
  }
  lines.push("");
  lines.push(
    usable
      ? `Ready. Backend selection is "${selected}".`
      : `Nothing usable for backend "${selected}". Fix an ✖ above, or run against the mock device with --backend mock.`,
  );
  process.stdout.write(`${lines.join("\n")}\n`);
  return usable ? 0 : 1;
}

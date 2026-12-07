#!/usr/bin/env node
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { applyEnvOverrides, DEFAULT_CONFIG, loadConfig, type KatoptronConfig } from "../core/config.js";
import { compactTree, describeElement, findElements, toFlatJson } from "../core/elements.js";
import { describePolicy } from "../core/policy.js";
import { createBackend } from "../core/registry.js";
import { BACKEND_NAMES, type BackendName, type DeviceKey } from "../core/types.js";
import { runFlow, stepAction, type Flow } from "../core/flows.js";
import { VERSION } from "../core/version.js";
import { stripBom } from "../core/text.js";
import { KatoptronRuntime } from "../mcp/runtime.js";
import { serveHttp, serveStdio } from "../mcp/server.js";
import { startMonitor, type MonitorOptions } from "../monitor/server.js";
import { writeDefaultFiles } from "./init.js";
import { doctor } from "./doctor.js";

const HELP = `katoptron ${VERSION} — an MCP server that drives a real iPhone from a Windows PC.

Usage
  katoptron serve [--http] [--port 8788] [--host 127.0.0.1] [--backend ios-usb|vibeview|mock]
                  [--monitor] [--monitor-port 8789] [--monitor-host 127.0.0.1] [--monitor-fps 2]
  katoptron monitor [--port 8789] [--host 127.0.0.1] [--fps 2] [--no-control]
  katoptron doctor [--json]
  katoptron init [--force]
  katoptron status
  katoptron observe [--screenshot] [--json]
  katoptron shot [--out FILE] [--inline]
  katoptron tap <@e12 | 100,200> | tap --label "Settings"
  katoptron type <text> [--submit]
  katoptron key <home|lock|enter|back|siri|recents>
  katoptron swipe --direction <up|down|left|right>
  katoptron scroll --direction <up|down|left|right>
  katoptron flow list
  katoptron flow show <name>
  katoptron flow import <file.json>
  katoptron flow run <name>
  katoptron policy [--json]
  katoptron version

Environment
  KATOPTRON_CONFIG           path to katoptron.config.json
  KATOPTRON_BACKEND          override the backend
  KATOPTRON_WDA_URL          WebDriverAgent URL (default http://127.0.0.1:8100)
  KATOPTRON_GO_IOS           path to the go-ios binary
  KATOPTRON_VIBEVIEW_SESSION attach to a VibeView session id
`;

interface Parsed {
  command: string;
  positionals: string[];
  flags: Record<string, string | boolean>;
}

function parse(argv: string[]): Parsed {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === undefined) continue;
    if (token.startsWith("--")) {
      const withoutPrefix = token.slice(2);
      const equals = withoutPrefix.indexOf("=");
      if (equals >= 0) {
        flags[withoutPrefix.slice(0, equals)] = withoutPrefix.slice(equals + 1);
        continue;
      }
      const next = argv[index + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[withoutPrefix] = next;
        index += 1;
      } else {
        flags[withoutPrefix] = true;
      }
      continue;
    }
    positionals.push(token);
  }

  if (flags["help"] === true || flags["h"] === true) {
    return { command: "help", positionals, flags };
  }
  if (flags["version"] === true && positionals.length === 0) {
    return { command: "version", positionals, flags };
  }

  const command = positionals.shift() ?? "serve";
  return { command, positionals, flags };
}

function flagString(flags: Record<string, string | boolean>, name: string): string | undefined {
  const value = flags[name];
  return typeof value === "string" ? value : undefined;
}

function flagBool(flags: Record<string, string | boolean>, name: string): boolean {
  return flags[name] === true || flags[name] === "true";
}

async function configForFlags(
  flags: Record<string, string | boolean>,
): Promise<{ config: KatoptronConfig; source: string }> {
  const loaded = await loadConfig();
  let config: KatoptronConfig = applyEnvOverrides(loaded.config);
  const backend = flagString(flags, "backend");
  if (backend) {
    if (!BACKEND_NAMES.includes(backend as BackendName)) {
      throw new Error(`Unknown backend "${backend}". Use one of: ${BACKEND_NAMES.join(", ")}.`);
    }
    config = { ...config, backend: backend as BackendName };
  }
  return { config, source: loaded.source };
}

async function makeRuntime(flags: Record<string, string | boolean>): Promise<KatoptronRuntime> {
  const loaded = await loadConfig();
  const { config } = await configForFlags(flags);
  return new KatoptronRuntime({ ...loaded, config });
}

function numeric(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw new Error(`--${name} expects a number, got "${value}".`);
  return parsed;
}

/**
 * Precedence: --no-monitor beats everything, then --monitor, then the config
 * file. A monitor that starts silently would open a port nobody asked for, so
 * it is off unless enabled here or in katoptron.config.json.
 */
function monitorOptions(
  config: KatoptronConfig,
  flags: Record<string, string | boolean>,
): MonitorOptions | undefined {
  if (flagBool(flags, "no-monitor")) return undefined;
  if (!flagBool(flags, "monitor") && !config.monitor.enabled) return undefined;
  return {
    host: flagString(flags, "monitor-host") ?? config.monitor.host,
    port: Math.trunc(numeric(flagString(flags, "monitor-port"), config.monitor.port, "monitor-port")),
    fps: numeric(flagString(flags, "monitor-fps"), config.monitor.fps, "monitor-fps"),
    control: config.monitor.control,
  };
}

function parseTapTarget(
  positionals: string[],
  flags: Record<string, string | boolean>,
): { ref: string } | { label: string } | { x: number; y: number } {
  const label = flagString(flags, "label");
  if (label) return { label };

  const raw = positionals.join(" ").trim();
  if (!raw) throw new Error('Give a target: @e12, 100,200, or --label "Settings".');
  if (raw.startsWith("@")) return { ref: raw };

  const match = /^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/.exec(raw);
  if (match) {
    return { x: Number(match[1]), y: Number(match[2]) };
  }
  return { label: raw };
}

async function main(): Promise<number> {
  const parsed = parse(process.argv.slice(2));
  const { command, positionals, flags } = parsed;

  try {
    switch (command) {
      case "help":
      case "--help":
        process.stdout.write(HELP);
        return 0;

      case "version":
        process.stdout.write(`${VERSION}\n`);
        return 0;

      case "init": {
        const result = await writeDefaultFiles(process.cwd(), flagBool(flags, "force"));
        process.stdout.write(result);
        return 0;
      }

      case "doctor": {
        const { config, source } = await configForFlags(flags);
        return await doctor(config, source, flagBool(flags, "json"));
      }

      case "serve": {
        const runtime = await makeRuntime(flags);
        const monitor = monitorOptions(runtime.config, flags);
        if (flagBool(flags, "http")) {
          const port = Number(flagString(flags, "port") ?? 8788);
          const host = flagString(flags, "host") ?? "127.0.0.1";
          await serveHttp(runtime, { host, port, ...(monitor ? { monitor } : {}) });
        } else {
          await serveStdio(runtime, monitor ? { monitor } : {});
        }
        return 0;
      }

      case "monitor": {
        const loaded = await loadConfig();
        const { config } = await configForFlags(flags);
        const runtime = new KatoptronRuntime({ ...loaded, config });
        const handle = await startMonitor(runtime, {
          host: flagString(flags, "host") ?? config.monitor.host,
          port: Math.trunc(numeric(flagString(flags, "port"), config.monitor.port, "port")),
          fps: numeric(flagString(flags, "fps"), config.monitor.fps, "fps"),
          control: !flagBool(flags, "no-control"),
        });
        process.stderr.write(`  token ${handle.token}\nPress Ctrl+C to stop.\n`);

        let closing = false;
        const shutdown = async (): Promise<void> => {
          if (closing) return;
          closing = true;
          await handle.close();
          await runtime.close();
          process.exit(0);
        };
        process.on("SIGINT", () => void shutdown());
        process.on("SIGTERM", () => void shutdown());
        await new Promise<void>(() => {
          /* stays alive while the monitor server is listening */
        });
        return 0;
      }

      case "status": {
        const runtime = await makeRuntime(flags);
        const device = await runtime.device();
        const info = await device.describe();
        const lines = [
          `backend       ${info.backend}`,
          `device        ${info.name}${info.model ? ` (${info.model})` : ""}`,
          `os            ${info.osVersion ?? "unknown"}`,
          `screen        ${info.screen.width}x${info.screen.height} pt`,
          `capabilities  ${info.capabilities.join(", ")}`,
          `config        ${runtime.configSource}`,
          `audit log     ${runtime.config.auditFile}`,
          "",
          "policy:",
          describePolicy(runtime.policy),
        ];
        if (info.detail) {
          lines.push("", "backend detail:");
          for (const [key, value] of Object.entries(info.detail)) lines.push(`  ${key}  ${value}`);
        }
        process.stdout.write(`${lines.join("\n")}\n`);
        await runtime.close();
        return 0;
      }

      case "observe": {
        const runtime = await makeRuntime(flags);
        const device = await runtime.device();
        const observation = await device.observe({
          screenshot: flagBool(flags, "screenshot"),
          ...(flagBool(flags, "inline") ? { inlineImage: true } : {}),
        });
        if (flagBool(flags, "json")) {
          process.stdout.write(
            `${JSON.stringify(
              {
                backend: observation.backend,
                screen: observation.screen,
                source: observation.source,
                elements: toFlatJson(observation.elements),
                screenshot: observation.screenshot
                  ? { path: observation.screenshot.path, width: observation.screenshot.width, height: observation.screenshot.height }
                  : undefined,
              },
              null,
              2,
            )}\n`,
          );
        } else {
          process.stdout.write(`${compactTree(observation).text}\n`);
          if (observation.screenshot?.path) {
            process.stdout.write(`\nscreenshot: ${observation.screenshot.path}\n`);
          }
        }
        await runtime.close();
        return 0;
      }

      case "shot": {
        const runtime = await makeRuntime(flags);
        const device = await runtime.device();
        const outPath = flagString(flags, "out") ?? (await runtime.screenshotPath());
        const shot = await device.screenshot({ outPath, inline: flagBool(flags, "inline") });
        process.stdout.write(
          `${shot.path ?? "(inline)"} ${shot.width}x${shot.height} ${shot.mimeType}\n`,
        );
        await runtime.close();
        return 0;
      }

      case "tap": {
        const runtime = await makeRuntime(flags);
        const device = await runtime.device();
        const target = parseTapTarget(positionals, flags);
        const outcome = await runtime.guard({ action: "tap", args: { target } }, () =>
          device.tap(target),
        );
        process.stdout.write(`${outcome.message ?? "tapped"}\n`);
        await runtime.close();
        return 0;
      }

      case "type": {
        const runtime = await makeRuntime(flags);
        const device = await runtime.device();
        const value = positionals.join(" ");
        if (!value) throw new Error("Give the text to type.");
        const outcome = await runtime.guard(
          { action: "type", text: value },
          () => device.typeText(value, { submit: flagBool(flags, "submit") }),
        );
        process.stdout.write(`${outcome.message ?? "typed"}\n`);
        await runtime.close();
        return 0;
      }

      case "key": {
        const runtime = await makeRuntime(flags);
        const device = await runtime.device();
        const key = (positionals[0] ?? "") as DeviceKey;
        if (!["home", "lock", "enter", "back", "siri", "recents"].includes(key)) {
          throw new Error("key must be one of: home, lock, enter, back, siri, recents.");
        }
        const outcome = await runtime.guard({ action: "key", args: { key } }, () =>
          device.pressKey(key),
        );
        process.stdout.write(`${outcome.message ?? key}\n`);
        await runtime.close();
        return 0;
      }

      case "swipe":
      case "scroll": {
        const runtime = await makeRuntime(flags);
        const device = await runtime.device();
        const direction = flagString(flags, "direction") ?? "up";
        if (!["up", "down", "left", "right"].includes(direction)) {
          throw new Error("direction must be up, down, left or right.");
        }
        const dir = direction as "up" | "down" | "left" | "right";
        const outcome = await runtime.guard(
          { action: command === "swipe" ? "swipe" : "scroll", args: { direction } },
          () => (command === "swipe" ? device.swipe({ direction: dir }) : device.scroll(dir)),
        );
        process.stdout.write(`${outcome.message ?? command}\n`);
        await runtime.close();
        return 0;
      }

      case "flow": {
        const sub = positionals[0] ?? "list";
        const runtime = await makeRuntime(flags);
        if (sub === "list") {
          const names = await runtime.flows.list();
          process.stdout.write(names.length > 0 ? `${names.join("\n")}\n` : "No flows recorded yet.\n");
          await runtime.close();
          return 0;
        }
        if (sub === "show") {
          const name = positionals[1];
          if (!name) throw new Error("flow show <name>");
          const flow = await runtime.flows.load(name);
          process.stdout.write(`${JSON.stringify(flow, null, 2)}\n`);
          await runtime.close();
          return 0;
        }
        if (sub === "import") {
          const file = positionals[1];
          if (!file) throw new Error("flow import <file.json>");
          const raw = await readFile(path.resolve(file), "utf8");
          const parsed = JSON.parse(stripBom(raw)) as Partial<Flow>;
          if (typeof parsed.name !== "string" || parsed.name.trim() === "") {
            throw new Error("The flow file needs a non-empty \"name\".");
          }
          if (!Array.isArray(parsed.steps) || parsed.steps.length === 0) {
            throw new Error("The flow file needs a non-empty \"steps\" array.");
          }
          const now = new Date().toISOString();
          const flow: Flow = {
            name: parsed.name,
            ...(parsed.description ? { description: parsed.description } : {}),
            createdAt: parsed.createdAt ?? now,
            updatedAt: now,
            steps: parsed.steps,
          };
          const saved = await runtime.flows.save(flow);
          process.stdout.write(`Imported ${flow.steps.length} step(s) → ${saved}\n`);
          await runtime.close();
          return 0;
        }
        if (sub === "run") {
          const name = positionals[1];
          if (!name) throw new Error("flow run <name>");
          const flow = await runtime.flows.load(name);
          await runtime.guard(
            {
              action: "flow.run",
              args: { flow: name, steps: flow.steps.length },
              ...(flagString(flags, "confirm") ? { confirm: flagString(flags, "confirm") } : {}),
            },
            async () => undefined,
          );
          const device = await runtime.device();
          const result = await runFlow(device, flow, {
            screenshotOnFailure: await runtime.screenshotPath(`flow-${name}-failure`),
            guard: async (step) => {
              const mapped = stepAction(step);
              if (!mapped) return;
              await runtime.guard(
                {
                  action: mapped.action,
                  args: { flow: name, step: step.kind },
                  ...(mapped.text ? { text: mapped.text } : {}),
                  ...(mapped.bundleId ? { bundleId: mapped.bundleId } : {}),
                },
                async () => undefined,
              );
            },
          });
          for (const step of result.steps) {
            process.stdout.write(`${step.ok ? "ok  " : "FAIL"} ${step.index + 1}. ${step.message}\n`);
          }
          await runtime.close();
          return result.ok ? 0 : 1;
        }
        throw new Error(`Unknown flow subcommand "${sub}". Use list, show or run.`);
      }

      case "policy": {
        const runtime = await makeRuntime(flags);
        if (flagBool(flags, "json")) {
          process.stdout.write(`${JSON.stringify(runtime.policy.permissions, null, 2)}\n`);
        } else {
          process.stdout.write(`${describePolicy(runtime.policy)}\n`);
        }
        return 0;
      }

      case "find": {
        const runtime = await makeRuntime(flags);
        const device = await runtime.device();
        const needle = positionals.join(" ");
        if (!needle) throw new Error("find <text>");
        const observation = await device.observe();
        const matches = findElements(observation, needle).slice(0, 15);
        process.stdout.write(
          matches.length === 0
            ? `Nothing matches "${needle}".\n`
            : `${matches.map((match) => describeElement(match.element)).join("\n")}\n`,
        );
        await runtime.close();
        return 0;
      }

      default:
        process.stderr.write(`Unknown command "${command}".\n\n${HELP}`);
        return 2;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const hint =
      error && typeof error === "object" && "hint" in error
        ? (error as { hint?: string }).hint
        : undefined;
    process.stderr.write(`\n✖ ${message}\n${hint ? `\n  hint: ${hint}\n` : ""}`);
    return 1;
  }
}

const exitCode = await main();
process.exitCode = exitCode;

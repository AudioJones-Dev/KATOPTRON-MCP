import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { BackendName } from "./types.js";
import { BACKEND_NAMES } from "./types.js";
import { stripBom } from "./text.js";

export interface IosUsbBackendConfig {
  /** Path to the go-ios binary, or just "ios" when it is on PATH. */
  goIosPath: string;
  /** WebDriverAgent endpoint after `ios forward <port> 8100`. */
  wdaUrl: string;
  /** Optional device UDID when more than one iPhone is plugged in. */
  udid?: string;
  /** How long a DVT screenshot may take before we give up. */
  screenshotTimeoutMs: number;
}

export interface VibeviewBackendConfig {
  command: string;
  /** Attach to an existing session instead of starting one. */
  sessionId?: string;
  app?: string;
  platform?: string;
  /** How long `vibeview dev --detach` may take before we give up. */
  waitForSessionMs: number;
}

export interface MockBackendConfig {
  deviceName: string;
}

export interface MonitorConfig {
  /** Start the live monitor whenever `serve` runs. */
  enabled: boolean;
  host: string;
  port: number;
  /** Capture rate cap. Screenshots are only pushed when pixels change. */
  fps: number;
  /** Allow pause/resume from the browser page (token-gated). */
  control: boolean;
}

export interface KatoptronConfig {
  backend: BackendName | "auto";
  stateDir: string;
  screenshotsDir: string;
  notesDir: string;
  flowsDir: string;
  policyFile: string;
  auditFile: string;
  backends: {
    "ios-usb": IosUsbBackendConfig;
    vibeview: VibeviewBackendConfig;
    mock: MockBackendConfig;
  };
  mcp: {
    maxElements: number;
  };
  monitor: MonitorConfig;
}

export interface LoadedConfig {
  config: KatoptronConfig;
  /** Absolute path of the file the values came from, or "<defaults>". */
  source: string;
  rootDir: string;
}

export const DEFAULT_CONFIG: KatoptronConfig = {
  backend: "auto",
  stateDir: ".katoptron",
  screenshotsDir: ".katoptron/screenshots",
  notesDir: ".katoptron/notes",
  flowsDir: ".katoptron/flows",
  policyFile: "permissions.json",
  auditFile: ".katoptron/audit.jsonl",
  backends: {
    "ios-usb": {
      goIosPath: "ios",
      wdaUrl: "http://127.0.0.1:8100",
      screenshotTimeoutMs: 20_000,
    },
    vibeview: {
      command: "vibeview",
      waitForSessionMs: 180_000,
    },
    mock: {
      deviceName: "Mock iPhone",
    },
  },
  mcp: {
    maxElements: 200,
  },
  monitor: {
    enabled: false,
    host: "127.0.0.1",
    port: 8789,
    fps: 2,
    control: true,
  },
};

function mergeDeep<T>(base: T, override: unknown): T {
  if (override === null || override === undefined) return base;
  if (Array.isArray(base) || typeof base !== "object") return override as T;
  if (typeof override !== "object" || Array.isArray(override)) return override as T;

  const result: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [key, value] of Object.entries(override as Record<string, unknown>)) {
    const current = (base as Record<string, unknown>)[key];
    result[key] = current === undefined ? value : mergeDeep(current, value);
  }
  return result as T;
}

function candidatePaths(cwd: string): string[] {
  const fromEnv = process.env["KATOPTRON_CONFIG"];
  if (fromEnv) return [path.resolve(cwd, fromEnv)];
  return [
    path.resolve(cwd, "katoptron.config.json"),
    path.join(homedir(), ".katoptron", "config.json"),
  ];
}

/**
 * Load katoptron.config.json from the working directory, else ~/.katoptron,
 * else fall back to defaults. Relative paths are resolved against the config
 * file's directory so `katoptron serve` behaves the same from any shell.
 */
export async function loadConfig(cwd = process.cwd()): Promise<LoadedConfig> {
  for (const candidate of candidatePaths(cwd)) {
    if (!existsSync(candidate)) continue;
    const raw = await readFile(candidate, "utf8");
    const parsed = JSON.parse(stripBom(raw)) as Partial<KatoptronConfig>;
    const merged = mergeDeep(DEFAULT_CONFIG, parsed);
    const rootDir = path.dirname(candidate);
    return { config: absolutize(merged, rootDir), source: candidate, rootDir };
  }

  // With no file, keep state next to the working directory.
  return { config: absolutize(DEFAULT_CONFIG, cwd), source: "<defaults>", rootDir: cwd };
}

function absolutize(config: KatoptronConfig, rootDir: string): KatoptronConfig {
  const resolve = (value: string): string => path.resolve(rootDir, value);
  const backend = config.backend;
  const normalizedBackend: BackendName | "auto" =
    backend === "auto" || BACKEND_NAMES.includes(backend as BackendName)
      ? backend
      : "auto";

  return {
    ...config,
    backend: normalizedBackend,
    stateDir: resolve(config.stateDir),
    screenshotsDir: resolve(config.screenshotsDir),
    notesDir: resolve(config.notesDir),
    flowsDir: resolve(config.flowsDir),
    policyFile: resolve(config.policyFile),
    auditFile: resolve(config.auditFile),
  };
}

/** Environment overrides that are handy in CI and in MCP client configs. */
export function applyEnvOverrides(config: KatoptronConfig): KatoptronConfig {
  const backend = process.env["KATOPTRON_BACKEND"];
  const wdaUrl = process.env["KATOPTRON_WDA_URL"];
  const goIos = process.env["KATOPTRON_GO_IOS"];
  const session = process.env["KATOPTRON_VIBEVIEW_SESSION"];

  return {
    ...config,
    backend:
      backend === "auto" || (backend && BACKEND_NAMES.includes(backend as BackendName))
        ? (backend as BackendName | "auto")
        : config.backend,
    backends: {
      ...config.backends,
      "ios-usb": {
        ...config.backends["ios-usb"],
        ...(wdaUrl ? { wdaUrl } : {}),
        ...(goIos ? { goIosPath: goIos } : {}),
      },
      vibeview: {
        ...config.backends.vibeview,
        ...(session ? { sessionId: session } : {}),
      },
    },
  };
}

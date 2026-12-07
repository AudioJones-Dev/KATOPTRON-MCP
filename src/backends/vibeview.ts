import path from "node:path";
import type { VibeviewBackendConfig } from "../core/config.js";
import { BackendUnavailableError, KatoptronError, UnsupportedCapabilityError } from "../core/errors.js";
import { extractJsonLines, runChecked, runSoft } from "../core/exec.js";
import { assignRefs, displayName, resolveTapTarget, scalePointToScreen } from "../core/elements.js";
import type {
  ActionOutcome,
  AlertState,
  Capability,
  DeviceBackend,
  DeviceInfo,
  DeviceKey,
  DeviceSession,
  Observation,
  ObserveOptions,
  Point,
  ProbeResult,
  ScreenshotOptions,
  ScreenshotResult,
  ScreenSize,
  SwipeInput,
  TapTarget,
  UiElement,
} from "../core/types.js";

const CAPABILITIES: Capability[] = [
  "observe.tree",
  "observe.screenshot",
  "act.tap",
  "act.longPress",
  "act.swipe",
  "act.scroll",
  "act.type",
  "act.key",
  "act.alert",
];

interface Frame {
  x: number;
  y: number;
  width: number;
  height: number;
}

function toFrame(value: unknown): Frame | undefined {
  if (!value) return undefined;
  if (Array.isArray(value) && value.length >= 4) {
    const [x, y, width, height] = value.map((part) => Number(part));
    if ([x, y, width, height].every((part) => Number.isFinite(part))) {
      return { x: x as number, y: y as number, width: width as number, height: height as number };
    }
    return undefined;
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const x = Number(record["x"] ?? record["left"] ?? 0);
    const y = Number(record["y"] ?? record["top"] ?? 0);
    const width = Number(record["width"] ?? record["w"] ?? 0);
    const height = Number(record["height"] ?? record["h"] ?? 0);
    if ([x, y, width, height].every((part) => Number.isFinite(part))) {
      return { x, y, width, height };
    }
  }
  if (typeof value === "string") {
    const numbers = value.match(/-?\d+(\.\d+)?/g)?.map(Number) ?? [];
    if (numbers.length >= 4) {
      return {
        x: numbers[0] as number,
        y: numbers[1] as number,
        width: numbers[2] as number,
        height: numbers[3] as number,
      };
    }
  }
  return undefined;
}

function childLists(node: Record<string, unknown>): unknown[] {
  for (const key of ["children", "elements", "nodes", "subtree"]) {
    const value = node[key];
    if (Array.isArray(value)) return value;
  }
  return [];
}

function rootList(payload: unknown): unknown[] {
  if (Array.isArray(payload)) return payload;
  if (!payload || typeof payload !== "object") return [];
  const record = payload as Record<string, unknown>;
  for (const key of ["elements", "tree", "nodes", "root", "screens", "result"]) {
    const value = record[key];
    if (Array.isArray(value)) return value;
    if (value && typeof value === "object") {
      const nested = rootList(value);
      if (nested.length > 0) return nested;
    }
  }
  return [];
}

export interface NormalizedTree {
  elements: UiElement[];
  screen: ScreenSize;
  nativeRefs: Set<string>;
}

/**
 * VibeView's ui-tree is JSON with element refs the CLI itself understands.
 * We keep those refs untouched (so a tap can address the exact element) and
 * synthesise local refs only for nodes that do not carry one.
 */
export function normalizeVibeviewTree(payload: unknown): NormalizedTree {
  const nativeRefs = new Set<string>();
  let synthetic = 0;
  let maxX = 0;
  let maxY = 0;

  const convert = (node: unknown, depth: number): UiElement | undefined => {
    if (!node || typeof node !== "object") return undefined;
    const record = node as Record<string, unknown>;

    const rawRef = record["ref"] ?? record["reference"] ?? record["elementRef"];
    let ref: string;
    if (typeof rawRef === "string" && rawRef.startsWith("@")) {
      ref = rawRef;
      nativeRefs.add(ref);
    } else {
      synthetic += 1;
      ref = `@l${synthetic}`;
    }

    const role = String(
      record["role"] ?? record["type"] ?? record["elementType"] ?? record["class"] ?? "element",
    );
    const labelValue = record["label"] ?? record["name"] ?? record["title"] ?? record["text"];
    const frame = toFrame(record["frame"] ?? record["rect"] ?? record["bounds"] ?? record["box"]) ?? {
      x: 0,
      y: 0,
      width: 0,
      height: 0,
    };

    maxX = Math.max(maxX, frame.x + frame.width);
    maxY = Math.max(maxY, frame.y + frame.height);

    const element: UiElement = {
      ref,
      role,
      ...(typeof labelValue === "string" ? { label: labelValue } : {}),
      ...(typeof record["value"] === "string" ? { value: record["value"] as string } : {}),
      ...(typeof record["identifier"] === "string"
        ? { identifier: record["identifier"] as string }
        : typeof record["accessibilityIdentifier"] === "string"
          ? { identifier: record["accessibilityIdentifier"] as string }
          : {}),
      enabled: record["enabled"] !== false,
      visible: record["visible"] !== false && record["hidden"] !== true,
      frame,
      depth,
      children: [],
    };

    for (const child of childLists(record)) {
      const converted = convert(child, depth + 1);
      if (converted) element.children.push(converted);
    }
    return element;
  };

  const elements: UiElement[] = [];
  for (const node of rootList(payload)) {
    const converted = convert(node, 0);
    if (converted) elements.push(converted);
  }

  const screen =
    (payload && typeof payload === "object"
      ? toFrame(
          (payload as Record<string, unknown>)["screen"] ??
            (payload as Record<string, unknown>)["device"],
        )
      : undefined) ?? { x: 0, y: 0, width: maxX, height: maxY };

  return {
    elements: assignRefs(elements),
    screen: { width: Math.round(screen.width), height: Math.round(screen.height) },
    nativeRefs,
  };
}

class VibeviewSession implements DeviceSession {
  readonly backend = "vibeview" as const;
  private sessionId: string | undefined;
  private ownsSession = false;
  private screen: ScreenSize = { width: 390, height: 844 };
  private pixelSize: ScreenSize | undefined;
  private lastObservation: Observation | undefined;
  private nativeRefs = new Set<string>();

  constructor(private readonly config: VibeviewBackendConfig) {
    this.sessionId = config.sessionId;
  }

  private async run(args: string[], timeoutMs = 60_000): Promise<unknown> {
    const fullArgs = [...args, "--json"];
    if (this.sessionId) fullArgs.push("--session", this.sessionId);

    const result = await runChecked(this.config.command, fullArgs, {
      timeoutMs,
      what: `vibeview ${args[0] ?? ""}`.trim(),
    });

    const parsed = extractJsonLines(result.stdout);
    // The CLI prints one JSON line per event; the last one is the result.
    return parsed.length > 0 ? parsed[parsed.length - 1] : { raw: result.stdout.trim() };
  }

  private async ensureSession(): Promise<string> {
    if (this.sessionId) return this.sessionId;

    const devArgs = ["dev", "--detach", "--json"];
    if (this.config.platform) devArgs.splice(2, 0, "--platform", this.config.platform);
    if (this.config.app) devArgs.splice(2, 0, "--app", this.config.app);

    const result = await runChecked(this.config.command, devArgs, {
      timeoutMs: this.config.waitForSessionMs,
      what: "vibeview dev --detach",
    });

    const events = extractJsonLines(result.stdout) as Array<Record<string, unknown>>;
    const ready = events.find(
      (event) => event["event"] === "session_ready" || typeof event["session_id"] === "string",
    );
    const sessionId = ready?.["session_id"];
    if (typeof sessionId !== "string") {
      throw new KatoptronError(
        "vibeview_session_failed",
        "vibeview dev started but did not report a session id.",
        "Run `vibeview dev --detach --json` by hand to see the raw output.",
      );
    }
    this.sessionId = sessionId;
    this.ownsSession = true;
    return sessionId;
  }

  async describe(): Promise<DeviceInfo> {
    await this.ensureSession();
    return {
      backend: this.backend,
      deviceId: this.sessionId ?? "vibeview-session",
      name: "VibeView cloud iPhone",
      platform: "ios",
      screen: this.screen,
      capabilities: CAPABILITIES,
      detail: {
        session: this.sessionId ?? "(unknown)",
        sessionOwner: this.ownsSession ? "katoptron" : "attached",
        command: this.config.command,
      },
    };
  }

  async observe(options: ObserveOptions = {}): Promise<Observation> {
    await this.ensureSession();
    const payload = await this.run(["ui-tree"], 90_000);
    const normalized = normalizeVibeviewTree(payload);
    if (normalized.screen.width > 0 && normalized.screen.height > 0) {
      this.screen = normalized.screen;
    }
    this.nativeRefs = normalized.nativeRefs;

    const observation: Observation = {
      backend: this.backend,
      deviceId: this.sessionId ?? "vibeview-session",
      capturedAt: new Date().toISOString(),
      screen: this.screen,
      source: "vibeview-tree",
      elements: normalized.elements,
    };

    if (options.screenshot) {
      observation.screenshot = await this.screenshot({
        outPath: path.join(
          options.outDir ?? path.join(process.cwd(), ".katoptron", "screenshots"),
          `observe-${Date.now()}.png`,
        ),
        inline: options.inlineImage ?? false,
      });
    }

    this.lastObservation = observation;
    return observation;
  }

  async screenshot(options: ScreenshotOptions = {}): Promise<ScreenshotResult> {
    await this.ensureSession();
    const outPath =
      options.outPath ?? path.join(process.cwd(), ".katoptron", "screenshots", `shot-${Date.now()}.png`);
    await this.run(["screenshot", "--out", outPath], 90_000);

    const { readFile } = await import("node:fs/promises");
    const buffer = await readFile(outPath);
    const base64 = buffer.toString("base64");
    const size =
      buffer.length > 24 && buffer[0] === 0x89
        ? { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) }
        : this.screen;
    this.pixelSize = size;

    return {
      path: outPath,
      ...(options.inline ? { base64 } : {}),
      mimeType: "image/png",
      width: size.width,
      height: size.height,
      capturedAt: new Date().toISOString(),
    };
  }

  private async resolve(target: TapTarget): Promise<{ point: Point; ref?: string; description: string }> {
    const observation = this.lastObservation ?? (await this.observe());
    const resolved = resolveTapTarget(observation, target);
    const point =
      "x" in target ? scalePointToScreen(resolved.point, this.screen, this.pixelSize) : resolved.point;
    const ref = resolved.element?.ref;
    return {
      point,
      ...(ref && this.nativeRefs.has(ref) ? { ref } : {}),
      description: resolved.description,
    };
  }

  async tap(target: TapTarget): Promise<ActionOutcome> {
    await this.ensureSession();
    const { point, ref, description } = await this.resolve(target);
    await this.run(ref ? ["tap", ref] : ["tap", `${point.x},${point.y}`]);
    this.lastObservation = undefined;
    return { ok: true, action: "tap", target: description, changed: "unknown", message: `tapped ${description}` };
  }

  async longPress(target: TapTarget, _durationMs?: number): Promise<ActionOutcome> {
    await this.ensureSession();
    const { ref, description } = await this.resolve(target);
    if (!ref) {
      throw new UnsupportedCapabilityError(
        this.backend,
        "long-pressing a coordinate",
        "VibeView's long-press takes an element ref; observe the screen first so the element has one.",
      );
    }
    await this.run(["long-press", ref]);
    this.lastObservation = undefined;
    return { ok: true, action: "longPress", target: description, changed: "unknown", message: `held ${description}` };
  }

  async swipe(input: SwipeInput): Promise<ActionOutcome> {
    await this.ensureSession();
    if ("direction" in input) {
      await this.run(["swipe", input.direction]);
      this.lastObservation = undefined;
      return { ok: true, action: "swipe", target: input.direction, changed: "unknown" };
    }
    await this.run([
      "drag",
      `${Math.round(scalePointToScreen(input.from, this.screen, this.pixelSize).x)},${Math.round(scalePointToScreen(input.from, this.screen, this.pixelSize).y)}`,
      `${Math.round(scalePointToScreen(input.to, this.screen, this.pixelSize).x)},${Math.round(scalePointToScreen(input.to, this.screen, this.pixelSize).y)}`,
    ]);
    this.lastObservation = undefined;
    return { ok: true, action: "swipe", target: "custom", changed: "unknown" };
  }

  async scroll(direction: "up" | "down" | "left" | "right"): Promise<ActionOutcome> {
    await this.ensureSession();
    await this.run(["scroll", direction]);
    this.lastObservation = undefined;
    return { ok: true, action: "scroll", target: direction, changed: "unknown" };
  }

  async typeText(text: string, options: { submit?: boolean } = {}): Promise<ActionOutcome> {
    await this.ensureSession();
    await this.run(["type", text]);
    if (options.submit) await this.run(["press", "enter"]);
    this.lastObservation = undefined;
    return {
      ok: true,
      action: "type",
      target: "focused field",
      changed: "unknown",
      message: `typed ${text.length} character(s)${options.submit ? " and submitted" : ""}`,
    };
  }

  async pressKey(key: DeviceKey): Promise<ActionOutcome> {
    await this.ensureSession();
    await this.run(["press", key]);
    this.lastObservation = undefined;
    return { ok: true, action: "key", target: key, changed: "unknown", message: `pressed ${key}` };
  }

  async launchApp(bundleId: string): Promise<ActionOutcome> {
    throw new UnsupportedCapabilityError(
      this.backend,
      `launching ${bundleId}`,
      "A VibeView session runs one uploaded app under test. Use the ios-usb backend to drive arbitrary apps on your own iPhone.",
    );
  }

  async alert(operation: "get" | "accept" | "dismiss", button?: string): Promise<ActionOutcome | AlertState> {
    await this.ensureSession();
    if (operation === "get") {
      const payload = (await this.run(["alert", "get"])) as Record<string, unknown>;
      const text =
        typeof payload["message"] === "string"
          ? payload["message"]
          : typeof payload["text"] === "string"
            ? payload["text"]
            : "";
      const buttons = Array.isArray(payload["buttons"])
        ? (payload["buttons"] as unknown[]).filter((entry): entry is string => typeof entry === "string")
        : [];
      return { present: Boolean(text), text, buttons };
    }
    const args = ["alert", operation];
    if (button) args.push("--button", button);
    await this.run(args);
    return { ok: true, action: "alert", target: operation, changed: "unknown" };
  }

  async close(): Promise<void> {
    // A detached VibeView session keeps running on purpose: stopping it would
    // throw away the device state the next call needs.
  }
}

export class VibeviewBackend implements DeviceBackend {
  readonly name = "vibeview" as const;
  private lastProbe: ProbeResult | undefined;

  constructor(private readonly config: VibeviewBackendConfig) {}

  async probe(): Promise<ProbeResult> {
    const hints: string[] = [];
    const version = await runSoft(this.config.command, ["--version"], { timeoutMs: 10_000 });
    const found = version.code === 0;
    if (!found) {
      hints.push("Install the CLI: `npm install -g vibeview`, then `vibeview login`.");
      this.lastProbe = {
        backend: this.name,
        available: false,
        detail: "vibeview CLI not found",
        hints,
      };
      return this.lastProbe;
    }

    const whoami = await runSoft(this.config.command, ["whoami", "--json"], { timeoutMs: 20_000 });
    const authenticated = whoami.code === 0;
    if (!authenticated) {
      hints.push("Authenticate once: `vibeview login` (or set VIBEVIEW_API_TOKEN).");
    }
    hints.push(
      "A VibeView session runs a build you upload; it is not your personal iPhone. Use ios-usb for that.",
    );

    this.lastProbe = {
      backend: this.name,
      available: authenticated,
      detail: authenticated
        ? `vibeview CLI ${version.stdout.trim().split(/\r?\n/)[0] ?? ""} · authenticated`
        : "vibeview CLI present but not logged in",
      hints,
    };
    return this.lastProbe;
  }

  async open(): Promise<DeviceSession> {
    if (!this.lastProbe) await this.probe();
    if (!this.lastProbe?.available) {
      throw new BackendUnavailableError(
        this.name,
        this.lastProbe?.detail ?? "unavailable",
        this.lastProbe?.hints.join(" "),
      );
    }
    return new VibeviewSession(this.config);
  }
}

/** Exported for tests: element naming survives odd ui-tree shapes. */
export const __test__ = { normalizeVibeviewTree, displayName };

import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { IosUsbBackendConfig } from "../core/config.js";
import { UnsupportedCapabilityError, BackendUnavailableError, KatoptronError } from "../core/errors.js";
import { runCommand, runSoft } from "../core/exec.js";
import { assignRefs, resolveTapTarget, scalePointToScreen } from "../core/elements.js";
import { parseXcuiSource } from "../core/xcui.js";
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
} from "../core/types.js";
import { WdaClient, type WdaStatus } from "./wda.js";

const UDID_PATTERN = /\b[0-9A-Fa-f]{8}-[0-9A-Fa-f]{16}\b|\b[0-9a-f]{40}\b/g;

interface ProbeState {
  goIosFound: boolean;
  goIosVersion?: string;
  devices: string[];
  wda?: WdaStatus;
  wdaError?: string;
}

/**
 * A physically connected iPhone, driven from Windows.
 *
 * Two independent channels:
 *   - observe: DVT screenshot over USB (go-ios), works with no developer setup
 *   - act:     WebDriverAgent HTTP, needs developer mode + a signed WDA
 *
 * The backend degrades honestly: without WDA it reports read-only, and every
 * action fails with the exact setup step that is missing.
 */
export class IosUsbSession implements DeviceSession {
  readonly backend = "ios-usb" as const;
  private readonly wda: WdaClient;
  private screen: ScreenSize = { width: 390, height: 844 };
  private pixelSize: ScreenSize | undefined;
  private lastObservation: Observation | undefined;
  private cachedInfo: DeviceInfo | undefined;

  constructor(
    private readonly config: IosUsbBackendConfig,
    private readonly probeState: ProbeState,
  ) {
    this.wda = new WdaClient(config.wdaUrl);
  }

  private get wdaReady(): boolean {
    return Boolean(this.probeState.wda?.ready);
  }

  private capabilities(): Capability[] {
    const base: Capability[] = ["observe.screenshot"];
    if (!this.wdaReady) return base;
    return [
      ...base,
      "observe.tree",
      "act.tap",
      "act.longPress",
      "act.swipe",
      "act.scroll",
      "act.type",
      "act.key",
      "act.alert",
      "app.launch",
    ];
  }

  private requireWda(action: string): never {
    throw new UnsupportedCapabilityError(
      this.backend,
      action,
      [
        "This iPhone is reachable for screenshots but WebDriverAgent is not running, so taps and typing are unavailable.",
        "Follow docs/setup-ios-usb.md: enable Developer Mode, install a signed WebDriverAgent, then run `ios runwda` and `ios forward 8100 8100`.",
        `Current WDA endpoint: ${this.config.wdaUrl}${this.probeState.wdaError ? ` (${this.probeState.wdaError})` : ""}`,
      ].join(" "),
    );
  }

  /**
   * WDA can start after this server did. Retry readiness once per action before
   * refusing, so a late `ios forward` does not require a restart. Still honest:
   * without WDA, input stays unavailable.
   */
  private async ensureWda(action: string): Promise<void> {
    if (this.probeState.wda?.ready) return;
    try {
      const status = await this.wda.status();
      if (status.ready) {
        this.probeState.wda = status;
        this.cachedInfo = undefined;
        return;
      }
    } catch (error) {
      this.probeState.wdaError = error instanceof Error ? error.message : String(error);
    }
    this.requireWda(action);
  }

  async describe(): Promise<DeviceInfo> {
    if (this.cachedInfo) return this.cachedInfo;
    const status = this.probeState.wda;
    const info: DeviceInfo = {
      backend: this.backend,
      deviceId: this.config.udid ?? this.probeState.devices[0] ?? "usb-iphone",
      name: status?.deviceName ?? "iPhone (USB)",
      platform: "ios",
      ...(status?.osVersion ? { osVersion: status.osVersion } : {}),
      screen: this.screen,
      capabilities: this.capabilities(),
      detail: {
        goIos: this.probeState.goIosVersion ?? this.config.goIosPath,
        wda: status ? `ready (${this.config.wdaUrl})` : `unavailable (${this.config.wdaUrl})`,
        mode: this.wdaReady ? "observe + act" : "observe only",
      },
    };
    this.cachedInfo = info;
    return info;
  }

  async observe(options: ObserveOptions = {}): Promise<Observation> {
    let elements: Observation["elements"] = [];
    let source: Observation["source"] = "none";

    if (this.wdaReady) {
      const xml = await this.wda.source();
      const parsed = parseXcuiSource(xml);
      elements = assignRefs(parsed.elements);
      if (parsed.screen.width > 0 && parsed.screen.height > 0) {
        this.screen = parsed.screen;
        this.cachedInfo = undefined;
      }
      source = "wda-xml";
      this.lastObservation = undefined;
    }

    const observation: Observation = {
      backend: this.backend,
      deviceId: (await this.describe()).deviceId,
      capturedAt: new Date().toISOString(),
      screen: this.screen,
      source,
      elements,
    };

    if (options.screenshot) {
      observation.screenshot = await this.screenshot({
        ...(options.outDir ? { outPath: path.join(options.outDir, `observe-${Date.now()}.png`) } : {}),
        inline: options.inlineImage ?? false,
      });
    }

    this.lastObservation = observation;
    return observation;
  }

  async screenshot(options: ScreenshotOptions = {}): Promise<ScreenshotResult> {
    const capturedAt = new Date().toISOString();

    if (this.wdaReady) {
      try {
        const base64 = await this.wda.screenshot();
        const buffer = Buffer.from(base64, "base64");
        const size = pngSize(buffer) ?? this.screen;
        this.pixelSize = size;
        if (options.outPath) {
          await mkdir(path.dirname(options.outPath), { recursive: true });
          await writeFile(options.outPath, buffer);
        }
        return {
          ...(options.outPath ? { path: options.outPath } : {}),
          ...(options.inline || !options.outPath ? { base64 } : {}),
          mimeType: "image/png",
          width: size.width,
          height: size.height,
          capturedAt,
        };
      } catch {
        // Fall through to the DVT screenshot path.
      }
    }

    const target = options.outPath ?? path.join(process.cwd(), `.katoptron/screenshot-${Date.now()}.png`);
    await mkdir(path.dirname(target), { recursive: true });

    const args = ["screenshot", "--output", target];
    if (this.config.udid) args.push("--udid", this.config.udid);
    let result = await runCommand(this.config.goIosPath, args, {
      timeoutMs: this.config.screenshotTimeoutMs,
    });
    if (result.code !== 0) {
      const fallbackArgs = ["screenshot", target];
      if (this.config.udid) fallbackArgs.push("--udid", this.config.udid);
      result = await runCommand(this.config.goIosPath, fallbackArgs, {
        timeoutMs: this.config.screenshotTimeoutMs,
      });
    }
    if (result.code !== 0) {
      throw new KatoptronError(
        "screenshot_failed",
        `Could not capture a screenshot: ${(result.stderr || result.stdout).trim().slice(-400)}`,
        "Check the iPhone is unlocked, trusted and connected, and that go-ios can see it (`ios list`).",
      );
    }

    const buffer = await import("node:fs/promises").then((fs) => fs.readFile(target));
    const size = pngSize(buffer) ?? this.screen;
    this.pixelSize = size;
    const base64 = buffer.toString("base64");
    return {
      path: target,
      ...(options.inline ? { base64 } : {}),
      mimeType: "image/png",
      width: size.width,
      height: size.height,
      capturedAt,
    };
  }

  private async resolve(target: TapTarget): Promise<{ point: Point; description: string }> {
    const observation = this.lastObservation ?? (await this.observe());
    const resolved = resolveTapTarget(observation, target);
    const point =
      "x" in target ? scalePointToScreen(resolved.point, this.screen, this.pixelSize) : resolved.point;
    return { point, description: resolved.description };
  }

  private outcome(action: ActionOutcome["action"], description: string, message: string): ActionOutcome {
    return { ok: true, action, target: description, changed: "unknown", message };
  }

  async tap(target: TapTarget): Promise<ActionOutcome> {
    await this.ensureWda("tapping");
    const { point, description } = await this.resolve(target);
    await this.wda.tap(point);
    this.lastObservation = undefined;
    return this.outcome("tap", description, `tapped ${description}`);
  }

  async longPress(target: TapTarget, durationMs = 800): Promise<ActionOutcome> {
    await this.ensureWda("long-pressing");
    const { point, description } = await this.resolve(target);
    await this.wda.longPress(point, durationMs);
    this.lastObservation = undefined;
    return this.outcome("longPress", description, `held ${description} for ${durationMs}ms`);
  }

  async swipe(input: SwipeInput): Promise<ActionOutcome> {
    await this.ensureWda("swiping");
    const { width, height } = this.screen;
    if ("direction" in input) {
      const from = { x: width / 2, y: height * 0.72 };
      const to = { x: width / 2, y: height * 0.28 };
      switch (input.direction) {
        case "up":
          await this.wda.drag(from, to, 400);
          break;
        case "down":
          await this.wda.drag(to, from, 400);
          break;
        case "left":
          await this.wda.drag({ x: width * 0.8, y: height / 2 }, { x: width * 0.2, y: height / 2 }, 400);
          break;
        case "right":
          await this.wda.drag({ x: width * 0.2, y: height / 2 }, { x: width * 0.8, y: height / 2 }, 400);
          break;
      }
      this.lastObservation = undefined;
      return this.outcome("swipe", input.direction, `swiped ${input.direction}`);
    }
    await this.wda.drag(
      scalePointToScreen(input.from, this.screen, this.pixelSize),
      scalePointToScreen(input.to, this.screen, this.pixelSize),
      input.durationMs ?? 500,
    );
    this.lastObservation = undefined;
    return this.outcome("swipe", "custom", "dragged between two points");
  }

  async scroll(direction: "up" | "down" | "left" | "right"): Promise<ActionOutcome> {
    await this.ensureWda("scrolling");
    const { width, height } = this.screen;
    // Scrolling down reveals content below: the finger moves up.
    const fingerDirection =
      direction === "down" ? "up" : direction === "up" ? "down" : direction;
    const from = { x: width / 2, y: height * 0.7 };
    const to = { x: width / 2, y: height * 0.3 };
    if (fingerDirection === "up") await this.wda.drag(from, to, 350);
    else if (fingerDirection === "down") await this.wda.drag(to, from, 350);
    else if (fingerDirection === "left")
      await this.wda.drag({ x: width * 0.8, y: height / 2 }, { x: width * 0.2, y: height / 2 }, 350);
    else await this.wda.drag({ x: width * 0.2, y: height / 2 }, { x: width * 0.8, y: height / 2 }, 350);
    this.lastObservation = undefined;
    return this.outcome("scroll", direction, `scrolled ${direction}`);
  }

  async typeText(text: string, options: { submit?: boolean } = {}): Promise<ActionOutcome> {
    await this.ensureWda("typing");
    await this.wda.typeKeys(options.submit ? `${text}\n` : text);
    this.lastObservation = undefined;
    return this.outcome(
      "type",
      "focused field",
      `typed ${text.length} character(s)${options.submit ? " and pressed enter" : ""}`,
    );
  }

  async pressKey(key: DeviceKey): Promise<ActionOutcome> {
    await this.ensureWda(`pressing ${key}`);
    switch (key) {
      case "home":
        await this.wda.home();
        break;
      case "lock":
        await this.wda.lock();
        break;
      case "enter":
        await this.wda.typeKeys("\n");
        break;
      case "back":
      case "siri":
      case "recents":
        throw new UnsupportedCapabilityError(
          this.backend,
          `the ${key} button over WebDriverAgent`,
          key === "back"
            ? "iOS has no system back button. Tap the app's own back control, or swipe from the left edge."
            : "Apple does not expose this button to WebDriverAgent.",
        );
    }
    this.lastObservation = undefined;
    return this.outcome("key", key, `pressed ${key}`);
  }

  async launchApp(bundleId: string): Promise<ActionOutcome> {
    await this.ensureWda("launching an app");
    await this.wda.launchApp(bundleId);
    this.lastObservation = undefined;
    return this.outcome("launchApp", bundleId, `launched ${bundleId}`);
  }

  async alert(operation: "get" | "accept" | "dismiss", _button?: string): Promise<ActionOutcome | AlertState> {
    await this.ensureWda("reading alerts");
    if (operation === "get") {
      const info = await this.wda.alertInfo();
      return { present: Boolean(info.text), text: info.text, buttons: info.buttons };
    }
    if (operation === "accept") await this.wda.acceptAlert();
    else await this.wda.dismissAlert();
    return this.outcome("alert", operation, `alert ${operation}ed`);
  }

  async close(): Promise<void> {
    await this.wda.deleteSession();
  }
}

function pngSize(buffer: Buffer): ScreenSize | undefined {
  if (buffer.length < 24) return undefined;
  const isPng =
    buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47;
  if (!isPng) return undefined;
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

export class IosUsbBackend implements DeviceBackend {
  readonly name = "ios-usb" as const;
  private state: ProbeState = { goIosFound: false, devices: [] };

  constructor(private readonly config: IosUsbBackendConfig) {}

  async probe(): Promise<ProbeResult> {
    const hints: string[] = [];

    const version = await runSoft(this.config.goIosPath, ["version"], { timeoutMs: 8_000 });
    const goIosFound = version.code === 0;
    const goIosVersion = goIosFound
      ? (version.stdout.trim().split(/\r?\n/)[0] ?? "present")
      : undefined;
    if (!goIosFound) {
      hints.push(
        "Install go-ios (a Windows-friendly iOS device toolkit): `go install github.com/danielpaulus/go-ios@latest`, then put %USERPROFILE%\\go\\bin on PATH.",
      );
      hints.push(
        "You also need Apple Mobile Device Support (the Apple Devices app from the Microsoft Store, or iTunes) so the iPhone is visible over USB.",
      );
    }

    let devices: string[] = [];
    if (goIosFound) {
      const list = await runSoft(this.config.goIosPath, ["list", "--details"], { timeoutMs: 15_000 });
      devices = Array.from(
        new Set([...(list.stdout.match(UDID_PATTERN) ?? [])].map((udid) => udid.toLowerCase())),
      );
      if (devices.length === 0) {
        hints.push(
          "No iPhone is visible. Unlock it, tap Trust on the phone, and check that the Apple Mobile Device Service is running.",
        );
      }
    }

    const wda = new WdaClient(this.config.wdaUrl);
    let status: WdaStatus | undefined;
    let wdaError: string | undefined;
    try {
      status = await wda.status();
    } catch (error) {
      wdaError = error instanceof Error ? error.message : String(error);
      hints.push(
        "Actions are unavailable until WebDriverAgent runs on the phone: see docs/setup-ios-usb.md (Developer Mode, signed WDA, `ios runwda`, `ios forward 8100 8100`).",
      );
    }

    this.state = {
      goIosFound,
      ...(goIosVersion ? { goIosVersion } : {}),
      devices,
      ...(status ? { wda: status } : {}),
      ...(wdaError ? { wdaError } : {}),
    };

    const available = goIosFound && (devices.length > 0 || Boolean(status));
    const detail = !goIosFound
      ? "go-ios not found"
      : devices.length === 0
        ? status
          ? `WebDriverAgent at ${this.config.wdaUrl} (no USB device listed)`
          : "go-ios found, no iPhone connected"
        : `${devices.length} iPhone(s) over USB · ${status ? `WDA ready at ${this.config.wdaUrl}` : "WDA not running (observe only)"}`;

    return { backend: this.name, available, detail, hints };
  }

  async open(): Promise<DeviceSession> {
    if (!this.state.goIosFound && !this.state.wda) {
      await this.probe();
    }
    if (!this.state.goIosFound && !this.state.wda) {
      throw new BackendUnavailableError(
        this.name,
        "neither go-ios nor WebDriverAgent is reachable",
        "Run `katoptron doctor` for the setup steps.",
      );
    }
    return new IosUsbSession(this.config, this.state);
  }
}

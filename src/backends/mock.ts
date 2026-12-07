import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { UnsupportedCapabilityError } from "../core/errors.js";
import { assignRefs, displayName, flatten, resolveTapTarget } from "../core/elements.js";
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
  ProbeResult,
  ScreenshotOptions,
  ScreenshotResult,
  SwipeInput,
  TapTarget,
  UiElement,
} from "../core/types.js";
import { Canvas } from "./png.js";

const SCREEN = { width: 390, height: 844 };

interface MockElement {
  id: string;
  role: string;
  label?: string;
  value?: string;
  frame: { x: number; y: number; width: number; height: number };
  to?: string;
  focus?: boolean;
}

interface MockScreen {
  id: string;
  app: string;
  title: string;
  back?: string;
  elements: MockElement[];
}

function rows(
  startY: number,
  items: Array<{ id: string; label: string; value?: string; to?: string }>,
): MockElement[] {
  return items.map((item, index) => ({
    id: item.id,
    role: "button",
    label: item.label,
    ...(item.value ? { value: item.value } : {}),
    frame: { x: 16, y: startY + index * 56, width: 358, height: 48 },
    ...(item.to ? { to: item.to } : {}),
  }));
}

const SCREENS: MockScreen[] = [
  {
    id: "home",
    app: "com.apple.springboard",
    title: "Home",
    elements: [
      { id: "icon.settings", role: "button", label: "Settings", frame: { x: 30, y: 140, width: 64, height: 64 }, to: "settings" },
      { id: "icon.mail", role: "button", label: "Mail", frame: { x: 118, y: 140, width: 64, height: 64 }, to: "mail" },
      { id: "icon.notes", role: "button", label: "Notes", frame: { x: 206, y: 140, width: 64, height: 64 }, to: "notes" },
      { id: "icon.photos", role: "button", label: "Photos", frame: { x: 294, y: 140, width: 64, height: 64 } },
    ],
  },
  {
    id: "settings",
    app: "com.apple.Preferences",
    title: "Settings",
    back: "home",
    elements: [
      { id: "back", role: "button", label: "Home", frame: { x: 12, y: 56, width: 80, height: 32 }, to: "home" },
      ...rows(120, [
        { id: "wifi", label: "Wi-Fi", value: "Home" },
        { id: "bluetooth", label: "Bluetooth", value: "On" },
        { id: "general", label: "General", to: "settings.general" },
        { id: "battery", label: "Battery", value: "87%" },
      ]),
    ],
  },
  {
    id: "settings.general",
    app: "com.apple.Preferences",
    title: "General",
    back: "settings",
    elements: [
      { id: "back", role: "button", label: "Settings", frame: { x: 12, y: 56, width: 90, height: 32 }, to: "settings" },
      ...rows(120, [
        { id: "about", label: "About" },
        { id: "update", label: "Software Update", value: "Up to date" },
        { id: "reset", label: "Transfer or Reset iPhone" },
      ]),
    ],
  },
  {
    id: "mail",
    app: "com.apple.mobilemail",
    title: "Inbox",
    back: "home",
    elements: [
      { id: "back", role: "button", label: "Home", frame: { x: 12, y: 56, width: 80, height: 32 }, to: "home" },
      ...rows(120, [
        { id: "mail.1", label: "Ana Ruiz", value: "Q4 numbers" },
        { id: "mail.2", label: "Bank", value: "Statement ready" },
        { id: "mail.3", label: "Design team", value: "Offsite plan" },
      ]),
    ],
  },
  {
    id: "notes",
    app: "com.apple.mobilenotes",
    title: "Notes",
    back: "home",
    elements: [
      { id: "back", role: "button", label: "Home", frame: { x: 12, y: 56, width: 80, height: 32 }, to: "home" },
      { id: "search", role: "textField", label: "Search", frame: { x: 16, y: 96, width: 358, height: 40 }, focus: true },
      { id: "new", role: "button", label: "New Note", frame: { x: 300, y: 148, width: 74, height: 32 } },
      ...rows(192, [{ id: "note.1", label: "Groceries", value: "milk, eggs" }]),
    ],
  },
];

const APP_TO_SCREEN: Record<string, string> = {
  "com.apple.springboard": "home",
  "com.apple.Preferences": "settings",
  "com.apple.mobilemail": "mail",
  "com.apple.mobilenotes": "notes",
};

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
  "app.launch",
];

/**
 * A deterministic in-memory iPhone used for tests, demos and `doctor` when no
 * real device is attached. It is deliberately small but it honours every part
 * of the DeviceSession contract, so the layers above it are exercised for real.
 */
class MockSession implements DeviceSession {
  readonly backend = "mock" as const;
  private current = SCREENS[0] as MockScreen;
  private readonly values = new Map<string, string>();
  private lastObservation: Observation | undefined;
  private readonly refToId = new Map<string, string>();

  constructor(private readonly deviceName: string) {}

  async describe(): Promise<DeviceInfo> {
    return {
      backend: this.backend,
      deviceId: "mock-iphone-1",
      name: this.deviceName,
      platform: "ios",
      osVersion: "18.2",
      model: "iPhone 15 (mock)",
      screen: SCREEN,
      capabilities: CAPABILITIES,
      detail: { app: this.current.app, screen: this.current.id },
    };
  }

  private screenById(id: string): MockScreen {
    return SCREENS.find((screen) => screen.id === id) ?? (SCREENS[0] as MockScreen);
  }

  private buildTree(): UiElement[] {
    this.refToId.clear();
    const root: UiElement = {
      ref: "",
      role: "application",
      label: this.current.title,
      identifier: this.current.app,
      enabled: true,
      visible: true,
      frame: { x: 0, y: 0, ...SCREEN },
      depth: 0,
      children: [],
    };

    const window: UiElement = {
      ref: "",
      role: "window",
      label: this.current.title,
      enabled: true,
      visible: true,
      frame: { x: 0, y: 0, ...SCREEN },
      depth: 1,
      children: [],
    };
    root.children.push(window);

    const elements = this.current.elements.map((definition) => {
      const element: UiElement = {
        ref: "",
        role: definition.role,
        ...(definition.label ? { label: definition.label } : {}),
        ...(this.values.get(definition.id) ?? definition.value
          ? { value: this.values.get(definition.id) ?? definition.value }
          : {}),
        identifier: definition.id,
        enabled: true,
        visible: true,
        frame: definition.frame,
        depth: 2,
        children: [],
      };
      return element;
    });
    window.children.push(...elements);

    assignRefs([root]);
    for (const element of flatten([root])) {
      if (element.identifier) this.refToId.set(element.ref, element.identifier);
    }
    return [root];
  }

  private buildObservation(): Observation {
    const elements = this.buildTree();
    this.lastObservation = {
      backend: this.backend,
      deviceId: "mock-iphone-1",
      capturedAt: new Date().toISOString(),
      screen: SCREEN,
      source: "mock",
      elements,
    };
    return this.lastObservation;
  }

  async observe(options: ObserveOptions = {}): Promise<Observation> {
    const observation = this.buildObservation();

    if (options.screenshot) {
      observation.screenshot = await this.screenshot({
        ...(options.outDir
          ? { outPath: path.join(options.outDir, `observe-${Date.now()}.png`) }
          : {}),
        inline: options.inlineImage ?? false,
      });
    }

    this.lastObservation = observation;
    return observation;
  }

  async screenshot(options: ScreenshotOptions = {}): Promise<ScreenshotResult> {
    const scale = 0.5;
    const width = Math.round(SCREEN.width * scale);
    const height = Math.round(SCREEN.height * scale);
    const canvas = new Canvas(width, height, [245, 245, 247]);
    canvas.fillRect(0, 0, width, 44 * scale, [28, 28, 30]);
    for (const definition of this.current.elements) {
      const { x, y, width: w, height: h } = definition.frame;
      canvas.fillRect(x * scale, y * scale, w * scale, h * scale, [220, 220, 225]);
    }

    const png = canvas.toPng();
    const capturedAt = new Date().toISOString();

    if (!options.outPath) {
      return {
        base64: png.toString("base64"),
        mimeType: "image/png",
        width,
        height,
        capturedAt,
      };
    }

    await mkdir(path.dirname(options.outPath), { recursive: true });
    await writeFile(options.outPath, png);
    return {
      path: options.outPath,
      ...(options.inline ? { base64: png.toString("base64") } : {}),
      mimeType: "image/png",
      width,
      height,
      capturedAt,
    };
  }

  private outcome(
    action: ActionOutcome["action"],
    target: string,
    message: string,
  ): ActionOutcome {
    return { ok: true, action, target, changed: "screen", message };
  }

  private ensureObservation(): Observation {
    return this.lastObservation ?? this.buildObservation();
  }

  private elementIdFor(target: TapTarget): string | undefined {
    const observation = this.ensureObservation();
    const resolved = resolveTapTarget(observation, target);
    if (!resolved.element) return undefined;
    return this.refToId.get(resolved.element.ref);
  }

  private activate(id: string | undefined): void {
    if (!id) return;
    const definition = this.current.elements.find((element) => element.id === id);
    if (definition?.to) {
      this.current = this.screenById(definition.to);
      this.lastObservation = undefined;
    }
  }

  async tap(target: TapTarget): Promise<ActionOutcome> {
    const observation = this.ensureObservation();
    const resolved = resolveTapTarget(observation, target);
    const id = resolved.element ? this.refToId.get(resolved.element.ref) : undefined;
    this.activate(id);
    return this.outcome("tap", resolved.description, `tapped ${resolved.description}`);
  }

  async longPress(target: TapTarget, _durationMs?: number): Promise<ActionOutcome> {
    const observation = this.ensureObservation();
    const resolved = resolveTapTarget(observation, target);
    return this.outcome("longPress", resolved.description, "mock long press has no extra effect");
  }

  async swipe(input: SwipeInput): Promise<ActionOutcome> {
    const direction = "direction" in input ? input.direction : "up";
    return this.outcome("swipe", direction, `swiped ${direction}`);
  }

  async scroll(direction: "up" | "down" | "left" | "right"): Promise<ActionOutcome> {
    return this.outcome("scroll", direction, `scrolled ${direction}`);
  }

  async typeText(text: string, options?: { submit?: boolean }): Promise<ActionOutcome> {
    const focused = this.current.elements.find((element) => element.focus);
    if (!focused) {
      throw new UnsupportedCapabilityError(
        this.backend,
        "typing with no focused field",
        "Tap a text field first, then type.",
      );
    }
    const next = `${this.values.get(focused.id) ?? ""}${text}${options?.submit ? "\n" : ""}`;
    this.values.set(focused.id, next.trim());
    this.lastObservation = undefined;
    return this.outcome("type", focused.id, `typed ${text.length} char(s) into ${focused.label ?? focused.id}`);
  }

  async pressKey(key: DeviceKey): Promise<ActionOutcome> {
    switch (key) {
      case "home": {
        this.current = this.screenById("home");
        this.lastObservation = undefined;
        return this.outcome("key", key, "went home");
      }
      case "back": {
        if (this.current.back) {
          this.current = this.screenById(this.current.back);
          this.lastObservation = undefined;
          return this.outcome("key", key, `back to ${this.current.title}`);
        }
        return this.outcome("key", key, "nothing to go back to");
      }
      case "enter": {
        return this.outcome("key", key, "submitted");
      }
      case "lock":
      case "recents":
      case "siri":
        return this.outcome("key", key, `mock ignored ${key}`);
    }
  }

  async launchApp(bundleId: string): Promise<ActionOutcome> {
    const screenId = APP_TO_SCREEN[bundleId];
    if (!screenId) {
      throw new UnsupportedCapabilityError(
        this.backend,
        `launching ${bundleId}`,
        `The mock device knows: ${Object.keys(APP_TO_SCREEN).join(", ")}`,
      );
    }
    this.current = this.screenById(screenId);
    this.lastObservation = undefined;
    return this.outcome("launchApp", bundleId, `opened ${bundleId}`);
  }

  async alert(operation: "get" | "accept" | "dismiss"): Promise<ActionOutcome | AlertState> {
    if (operation === "get") return { present: false, buttons: [] };
    return { ok: true, action: "alert", changed: "none", message: "no alert on screen" };
  }

  async close(): Promise<void> {
    // nothing to release
  }
}

export class MockBackend implements DeviceBackend {
  readonly name = "mock" as const;

  constructor(private readonly deviceName = "Mock iPhone") {}

  async probe(): Promise<ProbeResult> {
    return {
      backend: this.name,
      available: true,
      detail: `always available (${this.deviceName})`,
      hints: [],
    };
  }

  async open(): Promise<DeviceSession> {
    return new MockSession(this.deviceName);
  }
}

export { SCREENS as MOCK_SCREENS };

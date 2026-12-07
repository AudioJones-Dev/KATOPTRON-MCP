/**
 * Core domain types shared by every backend, the policy engine and the MCP layer.
 *
 * Design rule: backends translate the messy reality of a device into these
 * types, and nothing above this layer knows whether it is talking to a local
 * iPhone over WebDriverAgent, a VibeView cloud device, or the mock device.
 */

export type BackendName = "ios-usb" | "vibeview" | "mock";

export const BACKEND_NAMES: readonly BackendName[] = ["ios-usb", "vibeview", "mock"];

/** What a backend can actually do. Never advertise a capability you cannot honour. */
export type Capability =
  | "observe.tree"
  | "observe.screenshot"
  | "act.tap"
  | "act.longPress"
  | "act.swipe"
  | "act.scroll"
  | "act.type"
  | "act.key"
  | "act.alert"
  | "app.launch";

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Point {
  x: number;
  y: number;
}

export interface ScreenSize {
  width: number;
  height: number;
}

export interface UiElement {
  /** Observation-scoped handle, e.g. "@e12". Stale as soon as the screen changes. */
  ref: string;
  role: string;
  label?: string;
  value?: string;
  identifier?: string;
  enabled: boolean;
  visible: boolean;
  frame: Rect;
  depth: number;
  children: UiElement[];
}

export type TreeSource = "wda-xml" | "vibeview-tree" | "mock" | "none";

export interface ScreenshotResult {
  /** Absolute path on the machine running katoptron, when a file was written. */
  path?: string;
  /** Base64 PNG, only when the caller asked for an inline image. */
  base64?: string;
  mimeType: "image/png" | "image/jpeg";
  width: number;
  height: number;
  capturedAt: string;
}

export interface Observation {
  backend: BackendName;
  deviceId: string;
  capturedAt: string;
  screen: ScreenSize;
  source: TreeSource;
  elements: UiElement[];
  screenshot?: ScreenshotResult;
}

export type ActionKind =
  | "observe"
  | "screenshot"
  | "tap"
  | "longPress"
  | "swipe"
  | "scroll"
  | "type"
  | "key"
  | "launchApp"
  | "alert"
  | "flow.run";

export interface ActionOutcome {
  ok: boolean;
  action: ActionKind;
  /** Human-readable description of what was acted on. */
  target?: string;
  /**
   * "screen" means a new observation was taken and the screen changed,
   * "none" means the screen looked identical, "unknown" means the backend
   * cannot cheaply tell. Never promise more than the backend knows.
   */
  changed: "screen" | "none" | "unknown";
  message?: string;
  /** Fresh observation, when the backend returns one after acting. */
  observation?: Observation;
}

export type TapTarget =
  | { ref: string }
  | { label: string }
  | { x: number; y: number };

export type SwipeInput =
  | { direction: "up" | "down" | "left" | "right" }
  | { from: Point; to: Point; durationMs?: number };

export type DeviceKey =
  | "home"
  | "lock"
  | "enter"
  | "back"
  | "siri"
  | "recents";

export interface DeviceInfo {
  backend: BackendName;
  deviceId: string;
  name: string;
  platform: "ios" | "ipados" | "unknown";
  osVersion?: string;
  model?: string;
  screen: ScreenSize;
  capabilities: Capability[];
  /** Extra backend-specific truth, e.g. "WDA 17.x", "session ses_123". */
  detail?: Record<string, string>;
}

export interface ObserveOptions {
  /** Include a screenshot alongside the tree. */
  screenshot?: boolean;
  /** Inline the image instead of only writing it to disk. Use sparingly: costs context. */
  inlineImage?: boolean;
  /** Where to write the screenshot. Defaults to the configured screenshot directory. */
  outDir?: string;
  /** Cap the number of elements returned. Backends may return fewer. */
  maxElements?: number;
}

export interface ScreenshotOptions {
  outPath?: string;
  inline?: boolean;
}

export interface AlertState {
  present: boolean;
  text?: string;
  buttons: string[];
}

/**
 * One device under agent control. Implementations live in src/backends.
 * Every method may throw a KatoptronError subclass; the MCP layer turns those
 * into actionable tool errors.
 */
export interface DeviceSession {
  readonly backend: BackendName;

  describe(): Promise<DeviceInfo>;

  observe(options?: ObserveOptions): Promise<Observation>;

  screenshot(options?: ScreenshotOptions): Promise<ScreenshotResult>;

  tap(target: TapTarget): Promise<ActionOutcome>;

  longPress(target: TapTarget, durationMs?: number): Promise<ActionOutcome>;

  swipe(input: SwipeInput): Promise<ActionOutcome>;

  scroll(direction: "up" | "down" | "left" | "right"): Promise<ActionOutcome>;

  typeText(text: string, options?: { submit?: boolean }): Promise<ActionOutcome>;

  pressKey(key: DeviceKey): Promise<ActionOutcome>;

  launchApp(bundleId: string): Promise<ActionOutcome>;

  alert(
    operation: "get" | "accept" | "dismiss",
    button?: string,
  ): Promise<ActionOutcome | AlertState>;

  close(): Promise<void>;
}

export interface ProbeResult {
  backend: BackendName;
  available: boolean;
  /** One line the `doctor` command can print verbatim. */
  detail: string;
  /** Concrete next steps when `available` is false. */
  hints: string[];
}

export interface DeviceBackend {
  readonly name: BackendName;
  probe(): Promise<ProbeResult>;
  open(): Promise<DeviceSession>;
}

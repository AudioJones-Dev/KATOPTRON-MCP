/**
 * katoptron — public API.
 *
 * Most people only need the `katoptron` binary, but every piece is exported so
 * the device layer can be reused from another agent, a script or a test.
 */

export * from "./core/types.js";
export * from "./core/errors.js";
export {
  assignRefs,
  compactTree,
  describeElement,
  findElements,
  flatten,
  resolveTapTarget,
  scalePointToScreen,
} from "./core/elements.js";
export { parseXcuiSource } from "./core/xcui.js";
export {
  DEFAULT_PERMISSIONS,
  Policy,
  describePolicy,
  isMutating,
  loadPermissions,
  type PermissionMode,
  type Permissions,
} from "./core/policy.js";
export {
  DEFAULT_CONFIG,
  applyEnvOverrides,
  loadConfig,
  type LoadedConfig,
  type KatoptronConfig,
} from "./core/config.js";
export { RecordingSession, FlowStore, runFlow, stepAction, type Flow, type FlowStep } from "./core/flows.js";
export { NoteStore } from "./core/notes.js";
export { AuditLog, digestText } from "./core/audit.js";
export { EventBus, type RuntimeEvent } from "./core/events.js";
export { VERSION } from "./core/version.js";
export { createBackend, resolveBackend } from "./core/registry.js";
export { KatoptronRuntime } from "./mcp/runtime.js";
export { createMcpServer, serveHttp, serveStdio } from "./mcp/server.js";
export { startMonitor, type MonitorHandle, type MonitorOptions } from "./monitor/server.js";
export { FrameStream, type LiveFrame } from "./monitor/frames.js";
export { WdaClient } from "./backends/wda.js";
export { IosUsbBackend } from "./backends/ios-usb.js";
export { VibeviewBackend } from "./backends/vibeview.js";
export { MockBackend } from "./backends/mock.js";

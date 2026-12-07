import type { KatoptronConfig } from "./config.js";
import { BackendUnavailableError } from "./errors.js";
import type { BackendName, DeviceBackend, ProbeResult } from "./types.js";
import { IosUsbBackend } from "../backends/ios-usb.js";
import { MockBackend } from "../backends/mock.js";
import { VibeviewBackend } from "../backends/vibeview.js";

export function createBackend(name: BackendName, config: KatoptronConfig): DeviceBackend {
  switch (name) {
    case "ios-usb":
      return new IosUsbBackend(config.backends["ios-usb"]);
    case "vibeview":
      return new VibeviewBackend(config.backends.vibeview);
    case "mock":
      return new MockBackend(config.backends.mock.deviceName);
  }
}

/**
 * Pick a backend. "auto" prefers the real local iPhone, then a VibeView cloud
 * device, and never silently falls back to the mock device: pretending to drive
 * a phone would be worse than a clear error.
 */
export async function resolveBackend(
  config: KatoptronConfig,
): Promise<{ backend: DeviceBackend; probe: ProbeResult }> {
  if (config.backend !== "auto") {
    const backend = createBackend(config.backend, config);
    const probe = await backend.probe();
    if (!probe.available) {
      throw new BackendUnavailableError(
        backend.name,
        probe.detail,
        probe.hints.join(" ") || "Run `katoptron doctor`.",
      );
    }
    return { backend, probe };
  }

  const attempts: ProbeResult[] = [];
  for (const name of ["ios-usb", "vibeview"] as const) {
    const backend = createBackend(name, config);
    const probe = await backend.probe();
    if (probe.available) return { backend, probe };
    attempts.push(probe);
  }

  throw new BackendUnavailableError(
    "auto",
    attempts.map((attempt) => `${attempt.backend}: ${attempt.detail}`).join("; "),
    [
      ...attempts.flatMap((attempt) => attempt.hints),
      "Or run against the built-in mock device: `katoptron serve --backend mock`.",
    ].join(" "),
  );
}

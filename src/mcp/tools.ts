import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { NeedsConfirmationError, KatoptronError } from "../core/errors.js";
import { compactTree, describeElement, findElements, flatten } from "../core/elements.js";
import { describePolicy } from "../core/policy.js";
import { runFlow, stepAction } from "../core/flows.js";
import type {
  AlertState,
  DeviceKey,
  Observation,
  TapTarget,
} from "../core/types.js";
import type { KatoptronRuntime } from "./runtime.js";

type ToolResult = {
  content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>;
  isError?: boolean;
};

function text(value: string): ToolResult {
  return { content: [{ type: "text", text: value }] };
}

function fail(error: unknown): ToolResult {
  if (error instanceof NeedsConfirmationError) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: [
            `⏸ confirmation required: ${error.message}`,
            "",
            "Ask the user if they want this, then call the same tool again with:",
            `  confirm: "${error.token}"`,
          ].join("\n"),
        },
      ],
    };
  }
  if (error instanceof KatoptronError) {
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: [`✖ ${error.code}: ${error.message}`, error.hint ? `\nhint: ${error.hint}` : ""]
            .join("\n")
            .trim(),
        },
      ],
    };
  }
  return {
    isError: true,
    content: [{ type: "text", text: `✖ unexpected error: ${String(error)}` }],
  };
}

function tapTargetFrom(args: {
  ref?: string | undefined;
  label?: string | undefined;
  x?: number | undefined;
  y?: number | undefined;
}): TapTarget {
  if (args.ref) return { ref: args.ref };
  if (args.label) return { label: args.label };
  if (typeof args.x === "number" && typeof args.y === "number") {
    return { x: args.x, y: args.y };
  }
  throw new KatoptronError(
    "invalid_target",
    "Give one of: ref (from device_observe), label (visible text), or x and y.",
    "The cheapest option is a ref: call device_observe, then tap @eN.",
  );
}

function targetsSchema() {
  return {
    ref: z
      .string()
      .optional()
      .describe("Element reference from the latest device_observe, e.g. @e12."),
    label: z
      .string()
      .optional()
      .describe("Visible text of the element, when you do not have a ref."),
    x: z.number().optional().describe("Absolute x coordinate, when tapping a point."),
    y: z.number().optional().describe("Absolute y coordinate, when tapping a point."),
    confirm: z
      .string()
      .optional()
      .describe("Only when the previous call returned a confirmation token."),
  };
}

function summarizeObservation(observation: Observation): string {
  const tree = compactTree(observation);
  const screenshot = observation.screenshot
    ? `\nscreenshot: ${observation.screenshot.path ?? "(inline)"} ${observation.screenshot.width}x${observation.screenshot.height}`
    : "";
  if (observation.source === "none") {
    return `${tree.text}\n\nNo accessibility tree from this backend: it can only see pixels. Use device_screenshot and act with coordinates.${screenshot}`;
  }
  return `${tree.text}${screenshot}`;
}

function outcomeText(outcome: { ok: boolean; message?: string; target?: string }): string {
  return outcome.ok
    ? `✔ ${outcome.message ?? "done"}${outcome.target && !outcome.message ? ` (${outcome.target})` : ""}`
    : `✖ action reported failure${outcome.message ? `: ${outcome.message}` : ""}`;
}

function alertText(state: AlertState): string {
  if (!state.present) return "No system alert on screen.";
  return [
    "Alert on screen:",
    state.text ?? "(no text)",
    state.buttons.length > 0 ? `Buttons: ${state.buttons.join(", ")}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

export function registerTools(server: McpServer, runtime: KatoptronRuntime): void {
  server.registerTool(
    "device_status",
    {
      title: "Device status",
      description:
        "Which iPhone the agent is connected to, what it can do, and the active permission policy. Call this first.",
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async () => {
      try {
        const device = await runtime.device();
        const info = await device.describe();
        const lines = [
          `backend      ${info.backend} (${runtime.configSource === "<defaults>" ? "default config" : runtime.configSource})`,
          `device       ${info.name}${info.model ? ` · ${info.model}` : ""}`,
          `os           ${info.osVersion ?? "unknown"}`,
          `screen       ${info.screen.width}x${info.screen.height} pt`,
          `capabilities ${info.capabilities.join(", ")}`,
        ];
        if (info.detail) {
          for (const [key, value] of Object.entries(info.detail)) {
            lines.push(`${key.padEnd(12)} ${value}`);
          }
        }
        lines.push("", "policy:", describePolicy(runtime.policy));
        if (runtime.recording) lines.push("", "A flow recording is in progress.");
        if (info.backend === "vibeview") {
          lines.push(
            "",
            "Note: a VibeView session is your uploaded app on a cloud device, not your personal iPhone.",
          );
        }
        return text(lines.join("\n"));
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    "device_observe",
    {
      title: "Look at the screen",
      description:
        "Return what is on screen as a compact element tree with @refs, and optionally a screenshot. Start here, then act with the refs.",
      inputSchema: {
        screenshot: z
          .boolean()
          .optional()
          .describe("Also capture a screenshot (use when appearance matters)."),
        inline_image: z
          .boolean()
          .optional()
          .describe("Return the image itself instead of only a file path. Costs context."),
        max_elements: z.number().int().min(1).max(1000).optional(),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async ({ screenshot, inline_image, max_elements }) => {
      try {
        const device = await runtime.device();
        const observation = await runtime.guard(
          { action: "observe", args: { screenshot, inline_image } },
          () =>
            device.observe({
              screenshot: Boolean(screenshot),
              inlineImage: Boolean(inline_image),
              ...(screenshot ? { outDir: runtime.screenshotsDir } : {}),
            }),
        );

        const tree = compactTree(observation, {
          maxElements: max_elements ?? runtime.config.mcp.maxElements,
        });
        const body: ToolResult = {
          content: [
            { type: "text", text: summarizeObservation({ ...observation, elements: observation.elements }) },
          ],
        };
        if (tree.truncated) {
          body.content[0] = {
            type: "text",
            text: `${tree.text}`,
          };
        }
        if (inline_image && observation.screenshot?.base64) {
          body.content.push({
            type: "image",
            data: observation.screenshot.base64,
            mimeType: observation.screenshot.mimeType,
          });
        }
        return body;
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    "device_screenshot",
    {
      title: "Screenshot",
      description:
        "Capture the screen as a PNG. The UI tree has no colour or layout truth, so use this whenever appearance matters.",
      inputSchema: {
        inline: z.boolean().optional().describe("Return the image itself, not only the file path."),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async ({ inline }) => {
      try {
        const device = await runtime.device();
        const outPath = await runtime.screenshotPath("screenshot");
        const shot = await runtime.guard({ action: "screenshot" }, () =>
          device.screenshot({ outPath, inline: Boolean(inline) }),
        );
        const content: ToolResult["content"] = [
          {
            type: "text",
            text: `Screenshot ${shot.width}x${shot.height}${shot.path ? ` → ${shot.path}` : ""}`,
          },
        ];
        if (inline && shot.base64) {
          content.push({ type: "image", data: shot.base64, mimeType: shot.mimeType });
        }
        return { content };
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    "device_tap",
    {
      title: "Tap",
      description: "Tap an element by ref, by visible label, or by absolute point.",
      inputSchema: targetsSchema(),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async (args) => {
      try {
        const device = await runtime.device();
        const target = tapTargetFrom(args);
        const outcome = await runtime.guard(
          { action: "tap", args: { ...args }, ...(args.confirm ? { confirm: args.confirm } : {}) },
          () => device.tap(target),
        );
        return text(outcomeText(outcome));
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    "device_long_press",
    {
      title: "Long press",
      description: "Touch and hold an element: reorder, context menus, drag handles.",
      inputSchema: {
        ...targetsSchema(),
        duration_ms: z.number().int().min(200).max(10_000).optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async (args) => {
      try {
        const device = await runtime.device();
        const target = tapTargetFrom(args);
        const outcome = await runtime.guard(
          { action: "longPress", args: { ...args }, ...(args.confirm ? { confirm: args.confirm } : {}) },
          () => device.longPress(target, args.duration_ms),
        );
        return text(outcomeText(outcome));
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    "device_swipe",
    {
      title: "Swipe",
      description: "Swipe in a direction, or drag between two points (sliders, reordering, maps).",
      inputSchema: {
        direction: z.enum(["up", "down", "left", "right"]).optional(),
        from_x: z.number().optional(),
        from_y: z.number().optional(),
        to_x: z.number().optional(),
        to_y: z.number().optional(),
        duration_ms: z.number().int().min(100).max(10_000).optional(),
        confirm: z.string().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async (args) => {
      try {
        const device = await runtime.device();
        const input =
          args.direction !== undefined
            ? { direction: args.direction }
            : args.from_x !== undefined &&
                args.from_y !== undefined &&
                args.to_x !== undefined &&
                args.to_y !== undefined
              ? {
                  from: { x: args.from_x, y: args.from_y },
                  to: { x: args.to_x, y: args.to_y },
                  ...(args.duration_ms ? { durationMs: args.duration_ms } : {}),
                }
              : undefined;
        if (!input) {
          throw new KatoptronError(
            "invalid_target",
            "Give a direction, or from_x/from_y/to_x/to_y.",
          );
        }
        const outcome = await runtime.guard(
          { action: "swipe", args: { ...args }, ...(args.confirm ? { confirm: args.confirm } : {}) },
          () => device.swipe(input),
        );
        return text(outcomeText(outcome));
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    "device_scroll",
    {
      title: "Scroll",
      description: "Scroll the current view, the way a finger would.",
      inputSchema: {
        direction: z.enum(["up", "down", "left", "right"]),
        confirm: z.string().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async (args) => {
      try {
        const device = await runtime.device();
        const outcome = await runtime.guard(
          { action: "scroll", args: { ...args }, ...(args.confirm ? { confirm: args.confirm } : {}) },
          () => device.scroll(args.direction),
        );
        return text(outcomeText(outcome));
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    "device_type",
    {
      title: "Type text",
      description:
        "Type into the focused field. Never type passwords, one-time codes or seed phrases: the policy will block it and you should ask the user.",
      inputSchema: {
        text: z.string().min(1).max(4000),
        submit: z.boolean().optional().describe("Press Enter afterwards."),
        confirm: z.string().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async (args) => {
      try {
        const device = await runtime.device();
        const outcome = await runtime.guard(
          {
            action: "type",
            args: { submit: args.submit },
            text: args.text,
            ...(args.confirm ? { confirm: args.confirm } : {}),
          },
          () => device.typeText(args.text, { submit: args.submit }),
        );
        return text(outcomeText(outcome));
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    "device_key",
    {
      title: "Hardware key",
      description: "Press a device button: home, lock, enter, back, siri, recents. Backend support varies.",
      inputSchema: { key: z.enum(["home", "lock", "enter", "back", "siri", "recents"]) as z.ZodType<DeviceKey> },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async (args) => {
      try {
        const device = await runtime.device();
        const outcome = await runtime.guard({ action: "key", args: { key: args.key } }, () =>
          device.pressKey(args.key),
        );
        return text(outcomeText(outcome));
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    "device_launch_app",
    {
      title: "Open an app",
      description: "Launch an app by bundle identifier, e.g. com.apple.mobilenotes.",
      inputSchema: { bundle_id: z.string().min(3), confirm: z.string().optional() },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async (args) => {
      try {
        const device = await runtime.device();
        const outcome = await runtime.guard(
          {
            action: "launchApp",
            args: { bundle_id: args.bundle_id },
            bundleId: args.bundle_id,
            ...(args.confirm ? { confirm: args.confirm } : {}),
          },
          () => device.launchApp(args.bundle_id),
        );
        return text(outcomeText(outcome));
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    "device_alert",
    {
      title: "System alert",
      description:
        "Read, accept or dismiss a system alert (permissions, 'Open in app?', sign-in prompts). Read it before answering it.",
      inputSchema: {
        operation: z.enum(["get", "accept", "dismiss"]),
        button: z.string().optional().describe("Button label to press, when the alert offers several."),
        confirm: z.string().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async (args) => {
      try {
        const device = await runtime.device();
        const result = await runtime.guard(
          { action: "alert", args: { ...args }, ...(args.confirm ? { confirm: args.confirm } : {}) },
          () => device.alert(args.operation, args.button),
        );
        if (args.operation === "get") return text(alertText(result as AlertState));
        return text(outcomeText(result as { ok: boolean; message?: string }));
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    "device_find",
    {
      title: "Find on screen",
      description: "Search the current screen for text and return matching element refs.",
      inputSchema: { text: z.string().min(1) },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async ({ text: needle }) => {
      try {
        const device = await runtime.device();
        const observation = await runtime.guard({ action: "observe", args: { find: needle } }, () =>
          device.observe(),
        );
        const matches = findElements(observation, needle).slice(0, 15);
        if (matches.length === 0) {
          return text(`Nothing on screen matches "${needle}".`);
        }
        return text(
          [
            `${matches.length} match(es) for "${needle}":`,
            ...matches.map((match) => describeElement(match.element)),
          ].join("\n"),
        );
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    "flow_list",
    {
      title: "List recorded flows",
      description: "Flows are recorded action sequences that replay without a model.",
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async () => {
      try {
        const names = await runtime.flows.list();
        return text(names.length > 0 ? `Flows:\n${names.join("\n")}` : "No flows recorded yet.");
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    "flow_record_start",
    {
      title: "Start recording a flow",
      description:
        "Begin capturing device actions as a replayable flow. Drive the phone normally, then call flow_record_stop.",
      inputSchema: {},
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async () => {
      try {
        await runtime.startRecording();
        return text(
          "Recording. Every tap, type, swipe and key press from now on is captured. Call flow_record_stop with a name when done.",
        );
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    "flow_record_stop",
    {
      title: "Stop recording and save",
      description: "Save the recorded actions as a named flow.",
      inputSchema: {
        name: z.string().min(1).max(80),
        description: z.string().max(500).optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ name, description }) => {
      try {
        const { flow, preview, empty } = runtime.stopRecording(name, description);
        if (empty) {
          return text("Stopped, but nothing was recorded, so no flow was saved.");
        }
        const file = await runtime.flows.save(flow);
        return text(
          [
            `Saved ${flow.steps.length} step(s) to ${file}`,
            "",
            ...preview.map((line, index) => `${index + 1}. ${line}`),
          ].join("\n"),
        );
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    "flow_run",
    {
      title: "Replay a flow",
      description:
        "Run a recorded flow. Locators are re-resolved against each fresh screen, so small layout changes do not break it.",
      inputSchema: {
        name: z.string().min(1),
        screenshot_on_failure: z.boolean().optional(),
        confirm: z.string().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ name, screenshot_on_failure, confirm }) => {
      try {
        if (runtime.recording) {
          throw new KatoptronError(
            "recording_active",
            "A flow recording is in progress, so replaying a flow would record its steps into it.",
            "Call flow_record_stop first, then run the flow.",
          );
        }
        const flow = await runtime.flows.load(name);
        await runtime.guard(
          {
            action: "flow.run",
            args: { flow: name, steps: flow.steps.length },
            ...(confirm ? { confirm } : {}),
          },
          async () => undefined,
        );
        const device = await runtime.device();
        const screenshotPath = screenshot_on_failure
          ? await runtime.screenshotPath(`flow-${name}-failure`)
          : undefined;

        const result = await runFlow(device, flow, {
          ...(screenshotPath ? { screenshotOnFailure: screenshotPath } : {}),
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

        const lines = [
          `${result.ok ? "✔" : "✖"} flow "${result.flow}" ${result.ok ? "completed" : `failed at step ${(result.failedAt ?? 0) + 1}`}`,
          "",
          ...result.steps.map(
            (step) => `${step.ok ? "✔" : "✖"} ${step.index + 1}. ${step.message}`,
          ),
        ];
        if (!result.ok) {
          lines.push("", "Inspect the screen, fix the flow or re-record it.");
        }
        return { content: [{ type: "text", text: lines.join("\n") }], ...(result.ok ? {} : { isError: true }) };
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    "note_save",
    {
      title: "Save a note",
      description:
        "Keep one durable lesson about an app (where a control lives, what a flow needs) so the next session does not re-explore it.",
      inputSchema: {
        app: z.string().min(1).describe("Bundle id or app name."),
        note: z.string().min(1).max(4000),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ app, note }) => {
      try {
        const file = await runtime.notes.save(app, note);
        return text(`Saved note for ${app} → ${file}`);
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    "note_read",
    {
      title: "Read notes",
      description: "Read what previous sessions learned about an app.",
      inputSchema: { app: z.string().min(1) },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async ({ app }) => {
      try {
        const content = await runtime.notes.read(app);
        return text(content || `No notes for ${app} yet.`);
      } catch (error) {
        return fail(error);
      }
    },
  );
}

/** Exported for tests. */
export const __test__ = { tapTargetFrom, stepAction, summarizeObservation, flatten };

import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { KatoptronError } from "./errors.js";
import { elementText, findElements, flatten, resolveTapTarget } from "./elements.js";
import { stripBom } from "./text.js";
import type { Policy } from "./policy.js";
import type {
  ActionKind,
  ActionOutcome,
  AlertState,
  DeviceKey,
  DeviceSession,
  Observation,
  Point,
  ScreenshotResult,
  SwipeInput,
  TapTarget,
} from "./types.js";

export type FlowDirection = "up" | "down" | "left" | "right";

export type FlowTarget =
  | { by: "ref"; value: string }
  | { by: "label"; value: string }
  | { by: "point"; value: Point };

export type FlowStep =
  | { kind: "tap"; target: FlowTarget; description?: string }
  | { kind: "longPress"; target: FlowTarget; durationMs?: number; description?: string }
  | { kind: "type"; text: string; submit?: boolean }
  | { kind: "key"; key: DeviceKey }
  | { kind: "swipe"; direction: FlowDirection }
  | { kind: "scroll"; direction: FlowDirection }
  | { kind: "launchApp"; bundleId: string }
  | { kind: "wait"; ms: number }
  | { kind: "expectText"; text: string }
  | { kind: "observe"; screenshot?: boolean };

export interface Flow {
  name: string;
  description?: string;
  createdAt: string;
  updatedAt: string;
  steps: FlowStep[];
}

export interface FlowStepResult {
  index: number;
  kind: FlowStep["kind"];
  ok: boolean;
  message: string;
  screenshotPath?: string;
}

export interface FlowRunResult {
  flow: string;
  ok: boolean;
  steps: FlowStepResult[];
  failedAt?: number;
}

function safeName(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 100);
}

export class FlowStore {
  constructor(private readonly dir: string) {}

  private fileFor(name: string): string {
    return path.join(this.dir, `${safeName(name)}.json`);
  }

  async save(flow: Flow): Promise<string> {
    const file = this.fileFor(flow.name);
    await mkdir(this.dir, { recursive: true });
    await writeFile(file, `${JSON.stringify(flow, null, 2)}\n`, "utf8");
    return file;
  }

  async load(name: string): Promise<Flow> {
    const file = this.fileFor(name);
    if (!existsSync(file)) {
      const available = await this.list();
      throw new KatoptronError(
        "flow_not_found",
        `No flow named "${name}".`,
        available.length > 0 ? `Available flows: ${available.join(", ")}` : "Record one first.",
      );
    }
    return JSON.parse(stripBom(await readFile(file, "utf8"))) as Flow;
  }

  async list(): Promise<string[]> {
    if (!existsSync(this.dir)) return [];
    const entries = await readdir(this.dir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
      .map((entry) => entry.name.replace(/\.json$/, ""))
      .sort();
  }
}

/** Map a flow step to the policy action it represents (for guarding replays). */
export function stepAction(step: FlowStep): {
  action: ActionKind;
  text?: string;
  bundleId?: string;
} | undefined {
  switch (step.kind) {
    case "tap":
      return { action: "tap" };
    case "longPress":
      return { action: "longPress" };
    case "type":
      return { action: "type", text: step.text };
    case "key":
      return { action: "key" };
    case "swipe":
      return { action: "swipe" };
    case "scroll":
      return { action: "scroll" };
    case "launchApp":
      return { action: "launchApp", bundleId: step.bundleId };
    default:
      return undefined;
  }
}

function toTapTarget(target: FlowTarget): TapTarget {
  switch (target.by) {
    case "ref":
      return { ref: target.value };
    case "label":
      return { label: target.value };
    case "point":
      return { x: target.value.x, y: target.value.y };
  }
}

function describeStep(step: FlowStep): string {
  switch (step.kind) {
    case "tap":
    case "longPress":
      return `${step.kind} ${step.target.by}=${typeof step.target.value === "string" ? step.target.value : `${step.target.value.x},${step.target.value.y}`}`;
    case "type":
      return `type ${step.text.length} char(s)${step.submit ? " + enter" : ""}`;
    case "key":
      return `press ${step.key}`;
    case "swipe":
    case "scroll":
      return `${step.kind} ${step.direction}`;
    case "launchApp":
      return `launch ${step.bundleId}`;
    case "wait":
      return `wait ${step.ms}ms`;
    case "expectText":
      return `expect "${step.text}"`;
    case "observe":
      return "observe";
  }
}

/**
 * Execute a recorded flow, re-resolving every locator against a fresh
 * observation so a flow survives small layout changes and does not depend on
 * the refs of the session that recorded it.
 */
export interface FlowRunOptions {
  screenshotOnFailure?: string;
  /** Called before every step so the caller can enforce policy and rate limits. */
  guard?: (step: FlowStep, index: number) => Promise<void>;
}

export async function runFlow(
  session: DeviceSession,
  flow: Flow,
  options: FlowRunOptions = {},
): Promise<FlowRunResult> {
  const results: FlowStepResult[] = [];
  let observation: Observation | undefined;

  for (const [index, step] of flow.steps.entries()) {
    const label = describeStep(step);
    try {
      if (options.guard) await options.guard(step, index);
      let message = label;

      switch (step.kind) {
        case "tap":
        case "longPress": {
          observation = observation ?? (await session.observe());
          const resolved = resolveTapTarget(observation, toTapTarget(step.target));
          const outcome =
            step.kind === "tap"
              ? await session.tap(toTapTarget(step.target))
              : await session.longPress(toTapTarget(step.target), step.durationMs);
          observation = outcome.observation;
          message = `${label} → ${resolved.description}`;
          break;
        }
        case "type": {
          const outcome = await session.typeText(step.text, { submit: step.submit });
          observation = outcome.observation;
          message = `${label} → ${outcome.message ?? "typed"}`;
          break;
        }
        case "key": {
          const outcome = await session.pressKey(step.key);
          observation = outcome.observation;
          break;
        }
        case "swipe": {
          const outcome = await session.swipe({ direction: step.direction });
          observation = outcome.observation;
          break;
        }
        case "scroll": {
          const outcome = await session.scroll(step.direction);
          observation = outcome.observation;
          break;
        }
        case "launchApp": {
          const outcome = await session.launchApp(step.bundleId);
          observation = undefined;
          message = `${label} → ${outcome.message ?? "launched"}`;
          break;
        }
        case "wait": {
          await new Promise((resolve) => setTimeout(resolve, Math.min(step.ms, 30_000)));
          observation = undefined;
          break;
        }
        case "expectText": {
          observation = await session.observe();
          const found = findElements(observation, step.text);
          if (found.length === 0) {
            throw new KatoptronError(
              "expectation_failed",
              `Expected to see "${step.text}" on screen, but it is not there.`,
              "Re-record the flow if the app changed, or check the previous step worked.",
            );
          }
          message = `${label} → found ${found[0]?.element.ref}`;
          break;
        }
        case "observe": {
          observation = await session.observe({ screenshot: step.screenshot });
          message = `${label} → ${flatten(observation.elements).length} elements`;
          break;
        }
      }

      results.push({ index, kind: step.kind, ok: true, message });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      let screenshotPath: string | undefined;
      if (options.screenshotOnFailure) {
        try {
          const shot = await session.screenshot({ outPath: options.screenshotOnFailure });
          screenshotPath = shot.path;
        } catch {
          // The device may be gone; the step failure is the real signal.
        }
      }
      results.push({
        index,
        kind: step.kind,
        ok: false,
        message: `${label} → ${message}`,
        ...(screenshotPath ? { screenshotPath } : {}),
      });
      return { flow: flow.name, ok: false, steps: results, failedAt: index };
    }
  }

  return { flow: flow.name, ok: true, steps: results };
}

/**
 * Wrap a live session and turn every call into a replayable step.
 *
 * This is how a one-off exploration becomes a reusable flow: the agent drives
 * normally, the wrapper captures what was actually touched.
 */
export class RecordingSession implements DeviceSession {
  readonly backend: DeviceSession["backend"];
  private observation: Observation | undefined;
  private readonly steps: FlowStep[] = [];

  constructor(private readonly inner: DeviceSession) {
    this.backend = inner.backend;
  }

  private record(step: FlowStep): void {
    const last = this.steps[this.steps.length - 1];
    // Collapse consecutive keystrokes into one type step.
    if (
      step.kind === "type" &&
      last?.kind === "type" &&
      !last.submit &&
      !step.submit
    ) {
      last.text += step.text;
      return;
    }
    this.steps.push(step);
  }

  private targetFor(target: TapTarget, description?: string): FlowTarget {
    if ("label" in target) return { by: "label", value: target.label };
    if ("x" in target) return { by: "point", value: { x: target.x, y: target.y } };

    const element = this.observation
      ? flatten(this.observation.elements).find((candidate) => candidate.ref === target.ref)
      : undefined;

    if (element) {
      const text = element.label?.trim() || element.identifier?.trim();
      if (text) return { by: "label", value: text };
      return { by: "point", value: { x: element.frame.x + element.frame.width / 2, y: element.frame.y + element.frame.height / 2 } };
    }
    void description;
    // No observation to resolve against: keep the ref, which is at least honest.
    return { by: "ref", value: target.ref };
  }

  async describe() {
    return this.inner.describe();
  }

  async observe(options?: Parameters<DeviceSession["observe"]>[0]): Promise<Observation> {
    this.observation = await this.inner.observe(options);
    this.record({ kind: "observe", screenshot: options?.screenshot });
    return this.observation;
  }

  async screenshot(options?: { outPath?: string; inline?: boolean }): Promise<ScreenshotResult> {
    return this.inner.screenshot(options);
  }

  async tap(target: TapTarget): Promise<ActionOutcome> {
    const outcome = await this.inner.tap(target);
    this.record({ kind: "tap", target: this.targetFor(target) });
    this.observation = outcome.observation ?? this.observation;
    return outcome;
  }

  async longPress(target: TapTarget, durationMs?: number): Promise<ActionOutcome> {
    const outcome = await this.inner.longPress(target, durationMs);
    this.record({
      kind: "longPress",
      target: this.targetFor(target),
      ...(durationMs ? { durationMs } : {}),
    });
    return outcome;
  }

  async swipe(input: SwipeInput): Promise<ActionOutcome> {
    const outcome = await this.inner.swipe(input);
    if ("direction" in input) {
      this.record({ kind: "swipe", direction: input.direction });
    }
    return outcome;
  }

  async scroll(direction: FlowDirection): Promise<ActionOutcome> {
    const outcome = await this.inner.scroll(direction);
    this.record({ kind: "scroll", direction });
    return outcome;
  }

  async typeText(text: string, options?: { submit?: boolean }): Promise<ActionOutcome> {
    const outcome = await this.inner.typeText(text, options);
    this.record({ kind: "type", text, ...(options?.submit ? { submit: true } : {}) });
    return outcome;
  }

  async pressKey(key: DeviceKey): Promise<ActionOutcome> {
    const outcome = await this.inner.pressKey(key);
    this.record({ kind: "key", key });
    return outcome;
  }

  async launchApp(bundleId: string): Promise<ActionOutcome> {
    const outcome = await this.inner.launchApp(bundleId);
    this.record({ kind: "launchApp", bundleId });
    return outcome;
  }

  async alert(
    operation: "get" | "accept" | "dismiss",
    button?: string,
  ): Promise<ActionOutcome | AlertState> {
    return this.inner.alert(operation, button);
  }

  async close(): Promise<void> {
    // The recorder never owns the session lifetime.
  }

  /** Turn what was recorded into a flow. The caller decides where to save it. */
  toFlow(name: string, description?: string): Flow {
    const now = new Date().toISOString();
    return {
      name,
      ...(description ? { description } : {}),
      createdAt: now,
      updatedAt: now,
      steps: this.steps.filter(
        (step) => step.kind !== "observe" || step.screenshot === true,
      ),
    };
  }

  isEmpty(): boolean {
    return this.steps.length === 0;
  }

  /** Preview for the agent: what would be replayed. */
  preview(): string[] {
    return this.steps.map((step) => describeStep(step));
  }
}

/** Small helper used by the CLI when printing an observation. */
export function elementSummary(observation: Observation, limit = 12): string {
  const visible = flatten(observation.elements).filter((element) => element.visible);
  return visible
    .slice(0, limit)
    .map((element) => `${element.ref} ${elementText(element)}`)
    .join("\n");
}

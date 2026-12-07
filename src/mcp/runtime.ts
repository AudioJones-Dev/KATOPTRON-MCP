import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { AuditLog, digestText, summarizeArgs } from "../core/audit.js";
import type { LoadedConfig, KatoptronConfig } from "../core/config.js";
import {
  BackendUnavailableError,
  NeedsConfirmationError,
  KatoptronError,
  PolicyDeniedError,
} from "../core/errors.js";
import { EventBus } from "../core/events.js";
import { RecordingSession, FlowStore } from "../core/flows.js";
import { NoteStore } from "../core/notes.js";
import { Policy } from "../core/policy.js";
import { resolveBackend } from "../core/registry.js";
import type { ActionKind, DeviceBackend, DeviceSession, ProbeResult } from "../core/types.js";

export interface GuardContext {
  action: ActionKind;
  args?: Record<string, unknown>;
  text?: string;
  bundleId?: string;
  confirm?: string;
}

/**
 * Everything a tool call needs: one device, one policy, one audit trail.
 * The MCP layer holds no state of its own.
 */
export class KatoptronRuntime {
  readonly sessionId = randomUUID();
  readonly audit: AuditLog;
  readonly notes: NoteStore;
  readonly flows: FlowStore;
  readonly policy: Policy;
  /** Live feed for the monitor. Never a substitute for the audit log. */
  readonly events = new EventBus();
  readonly config: KatoptronConfig;
  readonly configSource: string;
  readonly screenshotsDir: string;

  private backendPromise: Promise<DeviceBackend> | undefined;
  private probeResult: ProbeResult | undefined;
  private devicePromise: Promise<DeviceSession> | undefined;
  private recorder: RecordingSession | undefined;

  constructor(private readonly loaded: LoadedConfig) {
    this.config = loaded.config;
    this.configSource = loaded.source;
    this.policy = Policy.fromFile(loaded.config.policyFile);
    this.audit = new AuditLog(loaded.config.auditFile);
    this.notes = new NoteStore(loaded.config.notesDir);
    this.flows = new FlowStore(loaded.config.flowsDir);
    this.screenshotsDir = loaded.config.screenshotsDir;
  }

  async ensureStateDirs(): Promise<void> {
    await mkdir(this.config.stateDir, { recursive: true });
    await mkdir(this.screenshotsDir, { recursive: true });
  }

  async probe(): Promise<ProbeResult> {
    const { probe } = await this.resolveBackend();
    return probe;
  }

  private async resolveBackend(): Promise<{ backend: DeviceBackend; probe: ProbeResult }> {
    if (!this.backendPromise) {
      this.backendPromise = resolveBackend(this.config).then((resolved) => {
        this.probeResult = resolved.probe;
        return resolved.backend;
      });
    }
    const backend = await this.backendPromise;
    return { backend, probe: this.probeResult ?? (await backend.probe()) };
  }

  /** The session tools talk to: the recorder when a flow is being captured. */
  async device(): Promise<DeviceSession> {
    if (this.recorder) return this.recorder;

    if (!this.devicePromise) {
      this.devicePromise = this.resolveBackend().then(async ({ backend }) => {
        await this.ensureStateDirs();
        return backend.open();
      });
    }
    try {
      return await this.devicePromise;
    } catch (error) {
      this.devicePromise = undefined;
      throw error;
    }
  }

  async startRecording(): Promise<void> {
    if (this.recorder) throw new KatoptronError("already_recording", "A flow recording is already running.");
    const session = await this.device();
    this.recorder = new RecordingSession(session);
  }

  stopRecording(name: string, description?: string) {
    const recorder = this.recorder;
    if (!recorder) throw new KatoptronError("not_recording", "No flow recording is running.");
    this.recorder = undefined;
    const flow = recorder.toFlow(name, description);
    return { flow, preview: recorder.preview(), empty: recorder.isEmpty() };
  }

  get recording(): boolean {
    return Boolean(this.recorder);
  }

  async screenshotPath(prefix = "shot"): Promise<string> {
    await this.ensureStateDirs();
    return path.join(this.screenshotsDir, `${prefix}-${Date.now()}.png`);
  }

  /**
   * Single choke point for policy, rate limiting and auditing. Every mutating
   * tool goes through here, so there is exactly one place to audit for bypasses.
   */
  async guard<T>(context: GuardContext, run: () => Promise<T>): Promise<T> {
    const started = Date.now();
    try {
      this.policy.enforce({
        action: context.action,
        args: context.args ?? {},
        ...(context.text !== undefined ? { text: context.text } : {}),
        ...(context.bundleId !== undefined ? { bundleId: context.bundleId } : {}),
        ...(context.confirm !== undefined ? { confirm: context.confirm } : {}),
      });

      const result = await run();
      const durationMs = Date.now() - started;
      const detail = summarizeArgs(context.args ?? {});
      const text = context.text !== undefined ? digestText(context.text) : undefined;

      void this.audit.write({
        sessionId: this.sessionId,
        backend: this.config.backend,
        action: context.action,
        outcome: "ok",
        durationMs,
        detail,
        ...(text !== undefined ? { text } : {}),
      });

      this.events.publish({
        kind: "action",
        action: context.action,
        outcome: "ok",
        durationMs,
        detail,
        ...(text !== undefined ? { text } : {}),
      });

      return result;
    } catch (error) {
      const outcome =
        error instanceof NeedsConfirmationError
          ? "confirm"
          : error instanceof PolicyDeniedError
            ? "denied"
            : "error";
      const durationMs = Date.now() - started;
      const detail = summarizeArgs(context.args ?? {});
      const text = context.text !== undefined ? digestText(context.text) : undefined;
      const errorDetail =
        error instanceof KatoptronError
          ? { code: error.code, message: error.message }
          : { code: "error", message: String(error) };

      void this.audit.write({
        sessionId: this.sessionId,
        backend: this.config.backend,
        action: context.action,
        outcome,
        durationMs,
        detail,
        ...(text !== undefined ? { text } : {}),
        error: errorDetail,
      });

      this.events.publish({
        kind: "action",
        action: context.action,
        outcome,
        durationMs,
        detail,
        ...(text !== undefined ? { text } : {}),
        error: errorDetail,
      });

      throw error;
    }
  }

  async close(): Promise<void> {
    this.recorder = undefined;
    if (!this.devicePromise) return;
    try {
      const session = await this.devicePromise;
      await session.close();
    } catch {
      // Best-effort cleanup.
    }
  }

  describeBackendHint(): string {
    if (this.probeResult?.available) return this.probeResult.detail;
    return "not probed yet";
  }

  static unavailable(error: unknown): never {
    if (error instanceof BackendUnavailableError) throw error;
    throw error;
  }
}

export function resolveStateDir(loaded: LoadedConfig): string {
  return path.resolve(loaded.rootDir, loaded.config.stateDir);
}

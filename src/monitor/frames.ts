import { randomBytes } from "node:crypto";
import { unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { DeviceInfo, DeviceSession } from "../core/types.js";

export interface LiveFrame {
  png: Buffer;
  capturedAt: string;
  receivedAt: number;
  width: number;
  height: number;
}

export interface FrameStats {
  /** Total captures since start, including unchanged frames. */
  frames: number;
  /** Frames actually pushed to viewers (deduplicated). */
  delivered: number;
  fps: number;
  intervalMs: number;
  lastFrameAt?: string;
  lastError?: string;
}

export interface FrameStreamOptions {
  /** Target capture interval. The loop backs off when a capture is slow. */
  intervalMs?: number;
  /** Stop capturing this long after the last viewer disappears. */
  idleAfterMs?: number;
  /** Screenshot output path. Defaults to a per-process file in the OS temp dir. */
  outPath?: string;
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Pulls screenshots on a timer and tells listeners only when the pixels
 * changed, so a still screen costs one capture cycle and no traffic.
 *
 * Frames deliberately bypass `runtime.guard`: a live view at 2 fps must not
 * write 7,200 audit rows an hour. The guard still blocks capture while the
 * kill switch is on, via `shouldCapture`.
 */
export class FrameStream {
  private readonly listeners = new Set<(frame: LiveFrame) => void>();
  private readonly intervalMs: number;
  private readonly idleAfterMs: number;
  private readonly outPath: string;

  private frame: LiveFrame | undefined;
  private info: DeviceInfo | undefined;
  private stopped = true;
  private demand = 0;
  private lastDemandAt = 0;
  private totalFrames = 0;
  private deliveredFrames = 0;
  private averageIntervalMs = 0;
  private lastCaptureAt = 0;
  private lastError: string | undefined;
  private loopPromise: Promise<void> | undefined;

  constructor(
    private readonly getSession: () => Promise<DeviceSession>,
    private readonly shouldCapture: () => boolean = () => true,
    options: FrameStreamOptions = {},
  ) {
    this.intervalMs = Math.max(100, options.intervalMs ?? 500);
    this.idleAfterMs = Math.max(0, options.idleAfterMs ?? 10_000);
    this.outPath =
      options.outPath ?? path.join(os.tmpdir(), `katoptron-live-${process.pid}-${randomBytes(3).toString("hex")}.png`);
  }

  get latest(): LiveFrame | undefined {
    return this.frame;
  }

  get deviceInfo(): DeviceInfo | undefined {
    return this.info;
  }

  get error(): string | undefined {
    return this.lastError;
  }

  /** A viewer is present. Release it when the viewer disconnects. */
  acquire(): () => void {
    this.demand += 1;
    this.lastDemandAt = Date.now();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.demand = Math.max(0, this.demand - 1);
      this.lastDemandAt = Date.now();
    };
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.loopPromise = this.loop();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await this.loopPromise;
    this.loopPromise = undefined;
    this.listeners.clear();
    try {
      await unlink(this.outPath);
    } catch {
      // Nothing to clean up.
    }
  }

  onFrame(listener: (frame: LiveFrame) => void): () => void {
    this.listeners.add(listener);
    this.lastDemandAt = Date.now();
    return () => {
      this.listeners.delete(listener);
      this.lastDemandAt = Date.now();
    };
  }

  stats(): FrameStats {
    return {
      frames: this.totalFrames,
      delivered: this.deliveredFrames,
      fps: this.averageIntervalMs > 0 ? Math.round((1000 / this.averageIntervalMs) * 10) / 10 : 0,
      intervalMs: Math.round(this.averageIntervalMs || this.intervalMs),
      ...(this.frame ? { lastFrameAt: this.frame.capturedAt } : {}),
      ...(this.lastError ? { lastError: this.lastError } : {}),
    };
  }

  private wanted(): boolean {
    return this.demand > 0 || Date.now() - this.lastDemandAt < this.idleAfterMs;
  }

  private async loop(): Promise<void> {
    while (!this.stopped) {
      const started = Date.now();
      if (this.wanted() && this.shouldCapture()) {
        await this.captureOnce();
      }
      const elapsed = Date.now() - started;
      // Slow backends (go-ios process spawns) get room to breathe.
      const wait = Math.min(Math.max(this.intervalMs, elapsed * 0.5), 10_000);
      await delay(wait);
    }
  }

  private async captureOnce(): Promise<void> {
    try {
      const session = await this.getSession();
      const shot = await session.screenshot({ outPath: this.outPath, inline: true });
      if (!shot.base64) throw new Error("backend returned no inline image");

      const png = Buffer.from(shot.base64, "base64");
      const now = Date.now();
      const changed = !this.frame || !this.frame.png.equals(png);

      this.frame = {
        png,
        capturedAt: shot.capturedAt,
        receivedAt: now,
        width: shot.width,
        height: shot.height,
      };
      this.totalFrames += 1;
      this.lastError = undefined;

      if (this.lastCaptureAt > 0) {
        const delta = now - this.lastCaptureAt;
        this.averageIntervalMs =
          this.averageIntervalMs === 0 ? delta : this.averageIntervalMs * 0.8 + delta * 0.2;
      } else {
        // First frame: report the configured cadence rather than 0 fps.
        this.averageIntervalMs = this.intervalMs;
      }
      this.lastCaptureAt = now;

      if (!this.info) {
        try {
          this.info = await session.describe();
        } catch {
          // Status degrades to backend/config only.
        }
      }

      if (changed) {
        this.deliveredFrames += 1;
        for (const listener of this.listeners) {
          try {
            listener(this.frame);
          } catch {
            // Ignore a broken stream; the next frame will try again.
          }
        }
      }
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
    }
  }
}
